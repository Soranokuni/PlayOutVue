# Reads and writes the localStorage of Aether's WebView2 without starting it.
# Dot-sourced by suite-backup.ps1 and suite-restore.ps1.
#
# Chromium keeps localStorage in a LevelDB folder. Copying that folder would also copy the API
# keys inside it, old values included, and a newer WebView2 can leave a profile an older one will
# not open. So the backup reads the current values out, and the restore writes a fresh database.
# Format: https://github.com/google/leveldb/tree/main/doc (log, table and impl notes).

if (-not ('Aether.WebViewStorage' -as [type])) {
    Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Text;

namespace Aether {
public static class WebViewStorage {
    static readonly uint[] Crc = MakeCrc();
    static uint[] MakeCrc() {
        var t = new uint[256];
        for (uint i = 0; i < 256; i++) { uint c = i; for (int k = 0; k < 8; k++) c = (c & 1) != 0 ? (c >> 1) ^ 0x82F63B78u : c >> 1; t[i] = c; }
        return t;
    }
    static uint MaskedCrc(byte[] a, int off, int len, int extra) {
        uint c = 0xFFFFFFFFu;
        if (extra >= 0) c = Crc[(c ^ (byte)extra) & 0xFF] ^ (c >> 8);
        for (int i = off; i < off + len; i++) c = Crc[(c ^ a[i]) & 0xFF] ^ (c >> 8);
        return Mask(c ^ 0xFFFFFFFFu);
    }
    static uint Mask(uint c) { return ((c >> 15) | (c << 17)) + 0xA282EAD8u; }

    static ulong Varint(byte[] a, ref int p) {
        ulong r = 0; int s = 0;
        while (true) { byte b = a[p++]; r |= (ulong)(b & 0x7F) << s; if ((b & 0x80) == 0) return r; s += 7; if (s > 63) throw new InvalidDataException("varint"); }
    }
    static void PutVarint(Stream o, ulong v) { while (v >= 0x80) { o.WriteByte((byte)(v | 0x80)); v >>= 7; } o.WriteByte((byte)v); }
    static byte[] Slice(byte[] a, int off, int len) { var r = new byte[len]; Buffer.BlockCopy(a, off, r, 0, len); return r; }
    static byte[] ReadShared(string path) {
        using (var f = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete)) {
            var r = new byte[f.Length]; int n = 0; while (n < r.Length) { int k = f.Read(r, n, r.Length - n); if (k <= 0) break; n += k; } return r;
        }
    }

    // Log files (also the MANIFEST): 32 KB blocks of checksummed fragments.
    static List<byte[]> LogRecords(byte[] a, bool strict) {
        var res = new List<byte[]>(); MemoryStream cur = null; int p = 0;
        while (p + 7 <= a.Length) {
            int left = 32768 - p % 32768;
            if (left < 7) { p += left; continue; }
            uint crc = BitConverter.ToUInt32(a, p); int len = BitConverter.ToUInt16(a, p + 4); int type = a[p + 6];
            if (type == 0 && len == 0) { p += left; continue; }
            // A torn record at the very end is what LevelDB itself drops after a crash.
            if (p + 7 + len > a.Length) break;
            if (MaskedCrc(a, p + 7, len, type) != crc) { if (strict) throw new InvalidDataException("bad checksum in log"); break; }
            if (type == 1) res.Add(Slice(a, p + 7, len));
            else if (type == 2) { cur = new MemoryStream(); cur.Write(a, p + 7, len); }
            else if (cur != null) { cur.Write(a, p + 7, len); if (type == 4) { res.Add(cur.ToArray()); cur = null; } }
            p += 7 + len;
        }
        return res;
    }

    static byte[] Unsnappy(byte[] a) {
        int p = 0; var o = new byte[(int)Varint(a, ref p)]; int d = 0;
        while (p < a.Length) {
            int tag = a[p++], kind = tag & 3, len, off;
            if (kind == 0) {
                len = tag >> 2;
                if (len >= 60) { int n = len - 59; len = 0; for (int i = 0; i < n; i++) len |= a[p++] << (8 * i); }
                len++; Buffer.BlockCopy(a, p, o, d, len); p += len; d += len; continue;
            }
            if (kind == 1) { len = ((tag >> 2) & 7) + 4; off = ((tag >> 5) << 8) | a[p++]; }
            else if (kind == 2) { len = (tag >> 2) + 1; off = a[p] | (a[p + 1] << 8); p += 2; }
            else { len = (tag >> 2) + 1; off = BitConverter.ToInt32(a, p); p += 4; }
            if (off <= 0 || off > d) throw new InvalidDataException("snappy");
            for (int i = 0; i < len; i++, d++) o[d] = o[d - off];
        }
        if (d != o.Length) throw new InvalidDataException("snappy length");
        return o;
    }
    static byte[] Block(byte[] f, int off, int size) {
        int type = f[off + size];
        // The table checksum covers the type byte after the data.
        if (MaskedCrc(f, off, size + 1, -1) != BitConverter.ToUInt32(f, off + size + 1)) throw new InvalidDataException("bad checksum in table");
        var raw = Slice(f, off, size);
        if (type == 0) return raw;
        if (type == 1) return Unsnappy(raw);
        throw new InvalidDataException("unknown compression " + type);
    }
    static IEnumerable<KeyValuePair<byte[], byte[]>> Entries(byte[] b) {
        int end = b.Length - 4 - 4 * BitConverter.ToInt32(b, b.Length - 4), p = 0; var key = new byte[0];
        while (p < end) {
            int shared = (int)Varint(b, ref p), extra = (int)Varint(b, ref p), vlen = (int)Varint(b, ref p);
            var k = new byte[shared + extra]; Buffer.BlockCopy(key, 0, k, 0, shared); Buffer.BlockCopy(b, p, k, shared, extra); p += extra;
            var v = Slice(b, p, vlen); p += vlen; key = k;
            yield return new KeyValuePair<byte[], byte[]>(k, v);
        }
    }

    class Cell { public ulong Seq; public byte[] Value; }
    static void Put(Dictionary<string, Cell> db, byte[] key, ulong seq, byte[] value) {
        string k = Convert.ToBase64String(key); Cell c;
        if (!db.TryGetValue(k, out c) || seq >= c.Seq) db[k] = new Cell { Seq = seq, Value = value };
    }

    static Dictionary<string, Cell> Load(string dir) {
        string manifest = Encoding.ASCII.GetString(ReadShared(Path.Combine(dir, "CURRENT"))).Trim();
        var live = new HashSet<ulong>(); ulong log = 0, prev = 0;
        foreach (var r in LogRecords(ReadShared(Path.Combine(dir, manifest)), true)) {
            int p = 0;
            while (p < r.Length) {
                ulong tag = Varint(r, ref p);
                if (tag == 1) { int n = (int)Varint(r, ref p); p += n; }
                else if (tag == 2) log = Varint(r, ref p);
                else if (tag == 9) prev = Varint(r, ref p);
                else if (tag == 3 || tag == 4) Varint(r, ref p);
                else if (tag == 5) { Varint(r, ref p); int n = (int)Varint(r, ref p); p += n; }
                else if (tag == 6) { Varint(r, ref p); live.Remove(Varint(r, ref p)); }
                else if (tag == 7) { Varint(r, ref p); live.Add(Varint(r, ref p)); Varint(r, ref p); int n = (int)Varint(r, ref p); p += n; n = (int)Varint(r, ref p); p += n; }
                else throw new InvalidDataException("unknown manifest tag " + tag);
            }
        }
        var db = new Dictionary<string, Cell>();
        foreach (ulong n in live) {
            string path = Path.Combine(dir, n.ToString("000000") + ".ldb");
            if (!File.Exists(path)) path = Path.ChangeExtension(path, ".sst");
            var f = ReadShared(path); int p = f.Length - 48;
            if (BitConverter.ToUInt64(f, f.Length - 8) != 0xdb4775248b80fb57UL) throw new InvalidDataException("not a table: " + path);
            Varint(f, ref p); Varint(f, ref p); int io = (int)Varint(f, ref p), isz = (int)Varint(f, ref p);
            foreach (var h in Entries(Block(f, io, isz))) {
                int q = 0; int bo = (int)Varint(h.Value, ref q), bs = (int)Varint(h.Value, ref q);
                foreach (var e in Entries(Block(f, bo, bs))) {
                    ulong trailer = BitConverter.ToUInt64(e.Key, e.Key.Length - 8);
                    Put(db, Slice(e.Key, 0, e.Key.Length - 8), trailer >> 8, (trailer & 0xFF) == 1 ? e.Value : null);
                }
            }
        }
        var logs = new List<ulong>();
        foreach (string path in Directory.GetFiles(dir, "*.log")) { ulong n; if (ulong.TryParse(Path.GetFileNameWithoutExtension(path), out n) && (n >= log || n == prev)) logs.Add(n); }
        logs.Sort();
        foreach (ulong n in logs) foreach (var r in LogRecords(ReadShared(Path.Combine(dir, n.ToString("000000") + ".log")), false)) {
            ulong seq = BitConverter.ToUInt64(r, 0); int count = BitConverter.ToInt32(r, 8), p = 12;
            for (int i = 0; i < count; i++, seq++) {
                int type = r[p++]; int kl = (int)Varint(r, ref p); var k = Slice(r, p, kl); p += kl; byte[] v = null;
                if (type == 1) { int vl = (int)Varint(r, ref p); v = Slice(r, p, vl); p += vl; }
                Put(db, k, seq, v);
            }
        }
        return db;
    }

    static byte[] Concat(byte[] a, byte[] b) { var r = new byte[a.Length + b.Length]; a.CopyTo(r, 0); b.CopyTo(r, a.Length); return r; }
    static byte[] Prefix(string origin) { return Encoding.UTF8.GetBytes("_" + origin + "\0"); }
    static byte[] Encode(string s) {
        foreach (char c in s) if (c > 0xFF) return Concat(new byte[] { 0 }, Encoding.Unicode.GetBytes(s));
        var r = new byte[s.Length + 1]; r[0] = 1; for (int i = 0; i < s.Length; i++) r[i + 1] = (byte)s[i]; return r;
    }
    static string Decode(byte[] b, int off) {
        if (b[off] == 0) return Encoding.Unicode.GetString(b, off + 1, b.Length - off - 1);
        var c = new char[b.Length - off - 1]; for (int i = 0; i < c.Length; i++) c[i] = (char)b[off + 1 + i]; return new string(c);
    }

    /// Current localStorage of one origin.
    public static SortedDictionary<string, string> Read(string dir, string origin) {
        var res = new SortedDictionary<string, string>(StringComparer.Ordinal); var prefix = Prefix(origin);
        foreach (var e in Load(dir)) {
            if (e.Value.Value == null) continue;
            var k = Convert.FromBase64String(e.Key); if (k.Length <= prefix.Length) continue;
            bool ours = true; for (int i = 0; i < prefix.Length && ours; i++) ours = k[i] == prefix[i];
            if (ours) res[Decode(k, prefix.Length)] = Decode(e.Value.Value, 0);
        }
        return res;
    }

    static void AppendLog(string path, byte[] rec) {
        using (var o = new FileStream(path, FileMode.CreateNew)) {
            int p = 0; bool first = true;
            do {
                int left = 32768 - (int)(o.Position % 32768);
                if (left < 7) { o.Write(new byte[left], 0, left); left = 32768; }
                int n = Math.Min(left - 7, rec.Length - p); bool last = p + n == rec.Length;
                int type = first ? (last ? 1 : 2) : (last ? 4 : 3);
                o.Write(BitConverter.GetBytes(MaskedCrc(rec, p, n, type)), 0, 4); o.WriteByte((byte)n); o.WriteByte((byte)(n >> 8)); o.WriteByte((byte)type);
                o.Write(rec, p, n); p += n; first = false;
            } while (p < rec.Length);
            o.Flush(true);
        }
    }

    /// A new database holding exactly these items. The folder must not exist or be empty.
    public static void Write(string dir, string origin, IDictionary<string, string> items) {
        Directory.CreateDirectory(dir);
        if (Directory.GetFileSystemEntries(dir).Length > 0) throw new IOException("Not empty: " + dir);
        var puts = new List<KeyValuePair<byte[], byte[]>>(); long size = 0;
        puts.Add(new KeyValuePair<byte[], byte[]>(Encoding.ASCII.GetBytes("VERSION"), Encoding.ASCII.GetBytes("1")));
        foreach (var e in items) { var k = Concat(Prefix(origin), Encode(e.Key)); var v = Encode(e.Value); size += k.Length + v.Length; puts.Add(new KeyValuePair<byte[], byte[]>(k, v)); }
        // LocalStorageAreaMetaData { 1: last_modified (microseconds since 1601), 2: size_bytes }
        var meta = new MemoryStream(); meta.WriteByte(8); PutVarint(meta, (ulong)(DateTime.UtcNow.ToFileTimeUtc() / 10)); meta.WriteByte(16); PutVarint(meta, (ulong)size);
        puts.Add(new KeyValuePair<byte[], byte[]>(Encoding.UTF8.GetBytes("META:" + origin), meta.ToArray()));
        var b = new MemoryStream(); b.Write(BitConverter.GetBytes(1UL), 0, 8); b.Write(BitConverter.GetBytes(puts.Count), 0, 4);
        foreach (var e in puts) { b.WriteByte(1); PutVarint(b, (ulong)e.Key.Length); b.Write(e.Key, 0, e.Key.Length); PutVarint(b, (ulong)e.Value.Length); b.Write(e.Value, 0, e.Value.Length); }
        AppendLog(Path.Combine(dir, "000003.log"), b.ToArray());
        var m = new MemoryStream(); var cmp = Encoding.ASCII.GetBytes("leveldb.BytewiseComparator");
        m.WriteByte(1); PutVarint(m, (ulong)cmp.Length); m.Write(cmp, 0, cmp.Length); m.WriteByte(2); PutVarint(m, 0); m.WriteByte(3); PutVarint(m, 4); m.WriteByte(4); PutVarint(m, 0);
        AppendLog(Path.Combine(dir, "MANIFEST-000002"), m.ToArray());
        File.WriteAllText(Path.Combine(dir, "CURRENT"), "MANIFEST-000002\n", new ASCIIEncoding());
    }
}
}
'@
}
