//! Pictures of the bank, kept by the sha256 of their bytes: `assets/<first 2>/<sha256>`.
//!
//! The file is written first and the row after it. A power cut between the two leaves a file
//! that no row names; the next `put_asset` of the same bytes takes it over.
#![allow(dead_code)] // The upload of logos calls this.

use super::bank::{now_ms, refuse, write, Bank, BankError, Result};
use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::PathBuf;

/// What the caller has already checked about the bytes.
#[derive(Debug, Clone)]
pub struct AssetMeta {
    pub mime: String,
    pub width: u32,
    pub height: u32,
    pub has_alpha: bool,
    pub source: String,
    pub official: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Asset {
    pub sha256: String,
    pub mime: String,
    pub width: u32,
    pub height: u32,
    pub has_alpha: bool,
    pub source: String,
    pub official: bool,
    pub bytes_path: String,
}

pub(super) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub(super) fn sha256(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

impl Bank {
    /// Same bytes, same row: a second time returns the row that is there. The one change it can
    /// make is from not official to official.
    pub fn put_asset(&self, bytes: &[u8], meta: &AssetMeta) -> Result<Asset> {
        let sha = sha256(bytes);
        let file = self.asset_file(&sha)?;
        self.with(|conn| {
            // Also repairs a file that is missing or damaged.
            if !std::fs::read(&file).is_ok_and(|there| sha256(&there) == sha) {
                let failed = |e: std::io::Error| BankError::Unavailable(format!("the picture was not written: {e}"));
                crate::atomic_fs::write_atomic(&file, bytes).map_err(failed)?;
                if sha256(&std::fs::read(&file).map_err(failed)?) != sha {
                    return Err(BankError::Unavailable("the picture was not written correctly".into()));
                }
            }
            let tx = write(conn)?;
            tx.execute(
                "INSERT INTO asset(sha256, mime, width, height, has_alpha, source, official, bytes_path, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) ON CONFLICT(sha256) DO NOTHING",
                params![
                    sha, meta.mime, meta.width, meta.height, meta.has_alpha, meta.source, meta.official,
                    format!("assets/{}/{sha}", &sha[..2]), now_ms()
                ],
            )?;
            if meta.official {
                tx.execute("UPDATE asset SET official = 1, source = ?2 WHERE sha256 = ?1 AND official = 0", params![sha, meta.source])?;
            }
            let asset = find_asset(&tx, &sha)?;
            tx.commit()?;
            asset.ok_or_else(|| BankError::Unavailable("the picture was not recorded".into()))
        })
    }

    pub fn asset(&self, sha: &str) -> Result<Option<Asset>> {
        self.with(|conn| find_asset(conn, sha))
    }

    /// The bytes, only if they still have the hash they are kept by.
    pub fn read_asset(&self, sha: &str) -> Result<Vec<u8>> {
        let file = self.asset_file(sha)?;
        if self.asset(sha)?.is_none() {
            return refuse("The picture is not in the bank.");
        }
        let bytes = std::fs::read(&file).map_err(|e| BankError::Refused(format!("The picture {sha} cannot be read: {e}")))?;
        if sha256(&bytes) != sha {
            return refuse(format!("The file of picture {sha} is damaged. Import it again."));
        }
        Ok(bytes)
    }

    pub(super) fn asset_file(&self, sha: &str) -> Result<PathBuf> {
        if sha.len() != 64 || !sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            return refuse("This is not the name of a picture in the bank.");
        }
        Ok(self.dir.join("assets").join(&sha[..2]).join(sha))
    }
}

fn find_asset(conn: &rusqlite::Connection, sha: &str) -> Result<Option<Asset>> {
    Ok(conn
        .query_row(
            "SELECT sha256, mime, width, height, has_alpha, source, official, bytes_path FROM asset WHERE sha256 = ?1",
            [sha],
            |r| {
                Ok(Asset {
                    sha256: r.get(0)?,
                    mime: r.get(1)?,
                    width: r.get(2)?,
                    height: r.get(3)?,
                    has_alpha: r.get(4)?,
                    source: r.get(5)?,
                    official: r.get(6)?,
                    bytes_path: r.get(7)?,
                })
            },
        )
        .optional()?)
}
