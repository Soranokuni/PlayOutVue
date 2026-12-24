import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { useSettingsStore } from './settings';
import { APP_VERSION } from '../lib/appVersion';

export type DiagnosticLevel = 'warn' | 'error';

export interface IngestorLogEntry {
    timestamp: number;
    level: DiagnosticLevel;
    scope: string;
    message: string;
}

const MAX_LOG_ENTRIES = 200;

export const useIngestorStatusStore = defineStore(
    'ingestorStatus',
    () => {
        const isIngestorOnline = ref(false);
        const lastSeenAt = ref<number | null>(null);
        const logEntries = ref<IngestorLogEntry[]>([]);
        // The health endpoint is exempt from the API token, so "online" alone
        // cannot tell the operator that every real call is being answered 401.
        const authRejected = ref(false);
        // Not persisted: the online state above survives a relaunch, so only a
        // heartbeat result from this session may report "offline".
        const checkedThisSession = ref(false);

        // What the transcoder says it is. Null while offline, or when it is too
        // old to say: neither is a reason to warn.
        const transcoderVersion = ref<string | null>(null);
        const hasOtherVersion = computed(
            () => isIngestorOnline.value && !!transcoderVersion.value && transcoderVersion.value !== APP_VERSION
        );

        const isOffline = computed(() => !isIngestorOnline.value);
        const isAuthRejected = computed(() => isIngestorOnline.value && authRejected.value);

        function setOnline(online: boolean, seenAt?: number) {
            isIngestorOnline.value = online;
            checkedThisSession.value = true;
            if (typeof seenAt === 'number') {
                lastSeenAt.value = seenAt;
            } else {
                lastSeenAt.value = Date.now();
            }
        }

        function setAuthRejected(rejected: boolean) {
            if (rejected === authRejected.value) return;
            authRejected.value = rejected;
            if (rejected) {
                log(
                    'ingestor-auth',
                    'Ingestor rejected the API token (HTTP 401). Set the token from `PlayoutTranscode gen-token` under Settings > PlayoutTranscode Ingestor API.',
                    'error'
                );
            }
        }

        function setTranscoderVersion(version: string | null | undefined) {
            const next = version || null;
            if (next === transcoderVersion.value) return;
            transcoderVersion.value = next;
            if (next && next !== APP_VERSION) {
                log('version', `Aether is ${APP_VERSION} and PlayoutTranscode is ${next}. Install the same version of both.`);
            }
        }

        function log(scope: string, message: string, level: DiagnosticLevel = 'warn') {
            // Write to the backend physical file logger regardless of UI toggles
            invoke('push_diagnostic_log', { level, scope, message }).catch(() => {});

            // If debugMode is false, completely halt reactive UI log pushes
            const settingsStore = useSettingsStore();
            if (!settingsStore.debugMode) {
                return;
            }

            const entry: IngestorLogEntry = {
                timestamp: Date.now(),
                level,
                scope,
                message,
            };
            logEntries.value.push(entry);
            if (logEntries.value.length > MAX_LOG_ENTRIES) {
                logEntries.value.shift();
            }
        }

        function logWarning(scope: string, message: string) {
            log(scope, message, 'warn');
        }

        function logError(scope: string, message: string) {
            log(scope, message, 'error');
        }

        function clearLog() {
            logEntries.value = [];
        }

        return {
            isIngestorOnline,
            lastSeenAt,
            logEntries,
            authRejected,
            isOffline,
            isAuthRejected,
            checkedThisSession,
            transcoderVersion,
            hasOtherVersion,
            setOnline,
            setAuthRejected,
            setTranscoderVersion,
            log,
            logWarning,
            logError,
            clearLog,
        };
    },
    {
        persist: {
            pick: ['isIngestorOnline', 'lastSeenAt'],
        },
    }
);
