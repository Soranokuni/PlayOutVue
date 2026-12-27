<script setup lang="ts">
import { computed, nextTick, ref, watch, onMounted, onUnmounted, type PropType } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { ask, message, open } from '@tauri-apps/plugin-dialog';
import { useSettingsStore, DEFAULT_CG_ADVISORY_CONFIG, type CgAdvisoryTemplateConfig } from '../stores/settings';
import { describePurgeOutcome, normalizePurgeOutcome } from '../lib/ingestorFeedback';
import { lazyComponent } from '../lib/lazyComponent';
import {
    processStatus,
    processState,
    isPrimaryInstance,
    isStarting,
    isStopping,
    startCasparServer,
    stopCasparServer,
    restartCasparServer,
    validateCasparExecutablePath,
    type CasparValidationInfo
} from '../services/casparProcess';
import { getActivePlayoutService, isPlayoutPlaying } from '../services/playout';
import { useMediaRootSettings } from '../composables/useMediaRootSettings';
import { afterTemplatesDeployed, fallbackSettingsChanged } from '../services/fallbackMonitor';
import { isAbsoluteClipPath } from '../lib/fallbackHealth';
import { applyForkFallbackSettings, engineMode, forkGraphicsChanged } from '../services/caspar';
import { STATION_LOGO_EVENT, type StationLogo } from '../services/graphicsBank';
import { describeError, describeErrorMessage, rawErrorText } from '../lib/describeError';
import { showToast } from '../lib/toasts';
import { SECRET_IDS, isKey, refreshSecrets, setSecret, type SecretId } from '../services/secrets';
import { appProfile, loadAppProfile, saveAppProfile, type AppModules, type ProfileId } from '../services/appProfile';
import BaseModal from './ui/BaseModal.vue';
import BaseButton from './ui/BaseButton.vue';
import ModalFooterActions from './ui/ModalFooterActions.vue';
import RadioCardGroup from './ui/RadioCardGroup.vue';
import SecretField from './SecretField.vue';
import SegmentedControl from './ui/SegmentedControl.vue';
import { setGraphicsBarView } from '../composables/graphicsBarControl';
import { moveFocus } from '../lib/moveFocus';
import { t } from '../i18n';
import type { BrandData } from '../services/brandKit';
import { THEMES, DEFAULT_THEME_ID, type ThemeDefinition, type ThemeId } from '../config/themes';
import { applyTheme, applyUiScale } from '../lib/theme';
import AppIcon from './ui/AppIcon.vue';
import type { IconName } from './ui/icons';
import { SETTINGS_RAIL, searchSettings, type SettingsSection } from '../lib/settingsSearch';
import { resetPanelLayout as resetSharedPanelLayout } from '../composables/usePanelLayout';

// PERF F-14: both tools are large, rarely used and already `v-if` guarded.
const { component: CasparConfigModal, preload: preloadCasparConfigModal } = lazyComponent(
    'CasparConfigModal',
    () => import('./CasparConfigModal.vue'),
);
const { component: DeckLinkWizard, preload: preloadDeckLinkWizard } = lazyComponent(
    'DeckLinkWizard',
    () => import('./DeckLinkWizard.vue'),
);

const { component: BrandKitSettings } = lazyComponent('BrandKitSettings', () => import('./settings/BrandKitSettings.vue'));

const props = defineProps({
  isOpen: Boolean,
  /** The rail section to open on, e.g. the engine from the connection chip. */
  initialSection: { type: String as PropType<SettingsSection>, default: 'appearance' }
});

const emit = defineEmits(['close']);
const settings = useSettingsStore();
const showCasparConfigurator = ref(false);
const showDecklinkWizard = ref(false);
/**
 * What waits for the Save of the Brand Kit, also while another section is open. Not part of Save
 * here. Dropped by a new object: a save of the kit that still runs then settles the old one.
 */
const brandUnsaved = ref<{ parts: Partial<BrandData> | null }>({ parts: null });
/**
 * UI §4.1: a left rail of groups replaces three emoji tabs holding
 * twelve sections. The class stays `settings-tab-btn` because
 * SettingsModalConfirmation.test.ts pins it. The rail and the search index
 * behind "Find a setting…" live in `lib/settingsSearch.ts`.
 */
const activeSection = ref<SettingsSection>(props.initialSection);
const modalBodyRef = ref<HTMLElement | null>(null);
const sectionFilter = ref('');

const searchHits = computed(() => searchSettings(sectionFilter.value));
const isSearching = computed(() => sectionFilter.value.trim().length > 0);

interface RailItem {
    key: string;
    section: SettingsSection;
    label: string;
    /** A search hit's section, under its title. */
    sub?: string;
    icon?: IconName;
    /** The section title a search hit scrolls to. */
    target?: string;
}

/** The rail, or while the filter has text, the settings that match it. */
const railItems = computed<RailItem[]>(() =>
    isSearching.value
        ? searchHits.value.map((hit) => ({
              key: `${hit.section}:${hit.title}`,
              section: hit.section,
              label: hit.title,
              sub: hit.sectionLabel,
              target: hit.title,
          }))
        : SETTINGS_RAIL.map((entry) => ({ key: entry.id, section: entry.id, label: entry.label, icon: entry.icon }))
);

/** The section title the last search jump landed on. */
const revealedTitle = ref<string | null>(null);
let pendingReveal: string | null = null;
let hitFlashTimer: ReturnType<typeof setTimeout> | null = null;

/** Scroll a section into view by its title and flash it once. */
const revealSection = (title: string) => {
    const pane = modalBodyRef.value;
    if (!pane) return;
    const heading = Array.from(pane.querySelectorAll<HTMLElement>('.section-title')).find(
        (el) => el.textContent?.trim() === title
    );
    const section = heading?.closest<HTMLElement>('.settings-section');
    if (!section) return;
    pane.scrollTop = Math.max(0, section.offsetTop - pane.offsetTop);
    pane.querySelectorAll('.settings-section.is-search-hit').forEach((el) => el.classList.remove('is-search-hit'));
    section.classList.add('is-search-hit');
    if (hitFlashTimer) clearTimeout(hitFlashTimer);
    hitFlashTimer = setTimeout(() => section.classList.remove('is-search-hit'), 1600);
};

const selectRailItem = (item: RailItem) => {
    revealedTitle.value = item.target ?? null;
    if (!item.target) {
        activeSection.value = item.section;
        return;
    }
    if (activeSection.value === item.section) {
        nextTick(() => revealSection(item.target!));
        return;
    }
    pendingReveal = item.target;
    activeSection.value = item.section;
};

const isRailItemActive = (item: RailItem) =>
    item.section === activeSection.value && (!item.target || item.target === revealedTitle.value);

const goToFirstHit = () => {
    const first = railItems.value[0];
    if (isSearching.value && first) selectRailItem(first);
};

// UI F-07: the panes share one scroll container, so moving between them carried
// the previous offset over -- the Playout pane opened scrolled to its bottom.
// A search jump scrolls to its section instead.
watch(activeSection, () => {
    nextTick(() => {
        const title = pendingReveal;
        pendingReveal = null;
        if (title) revealSection(title);
        else if (modalBodyRef.value) modalBodyRef.value.scrollTop = 0;
    });
});

// The pane follows the best match as the operator types.
watch(
    () => searchHits.value[0],
    (best, previous) => {
        if (!best || (previous && best.section === previous.section && best.title === previous.title)) return;
        goToFirstHit();
    }
);

onUnmounted(() => {
    if (hitFlashTimer) clearTimeout(hitFlashTimer);
});
const validationInfo = ref<CasparValidationInfo | null>(null);
const isValidating = ref(false);

const detectedCasparDir = computed(() => {
    if (validationInfo.value?.parentDir) {
        return validationInfo.value.parentDir.replace(/\\/g, '/');
    }
    const raw = localState.value.casparcgExecutablePath;
    if (!raw) return '';
    const norm = raw.replace(/\\/g, '/').trim();
    if (!norm) return '';
    if (norm.toLowerCase().endsWith('.exe')) {
        return norm.substring(0, norm.lastIndexOf('/'));
    }
    return norm.replace(/\/$/, '');
});

const effectiveCasparConfigPath = computed(() => {
    if (localState.value.casparConfigPath?.trim()) {
        return localState.value.casparConfigPath.trim();
    }
    if (settings.casparConfigPath?.trim()) {
        return settings.casparConfigPath.trim();
    }
    if (detectedCasparDir.value) {
        return `${detectedCasparDir.value}/${localState.value.casparcgConfigFilename || 'casparcg.config'}`;
    }
    return '';
});

const syncCasparDerivedPaths = (path: string) => {
    if (!path || !path.trim()) return;
    const norm = path.replace(/\\/g, '/').trim();
    const dir = norm.toLowerCase().endsWith('.exe') ? norm.substring(0, norm.lastIndexOf('/')) : norm.replace(/\/$/, '');
    if (dir) {
        if (!localState.value.casparConfigPath || localState.value.casparConfigPath.includes('casparcg.config')) {
            localState.value.casparConfigPath = `${dir}/${localState.value.casparcgConfigFilename || 'casparcg.config'}`;
        }
        if (!localState.value.localMediaPath) {
            localState.value.localMediaPath = `${dir}/media`;
        }
    }
};

const onCasparConfigPathUpdate = (newPath: string) => {
    if (newPath) {
        localState.value.casparConfigPath = newPath;
        settings.updateSettings({ casparConfigPath: newPath });
    }
};

const onDecklinkWizardClose = () => {
    showDecklinkWizard.value = false;
    if (settings.casparConfigPath) {
        localState.value.casparConfigPath = settings.casparConfigPath;
    }
    if (settings.localMediaPath) {
        localState.value.localMediaPath = settings.localMediaPath;
    }
    if (settings.casparcgExecutablePath && !localState.value.casparcgExecutablePath) {
        localState.value.casparcgExecutablePath = settings.casparcgExecutablePath;
    }
    if (settings.playoutProfile) {
        localState.value.playoutProfile = settings.playoutProfile;
    }
};

const onConfigFilenameInput = (e: Event) => {
    const filename = (e.target as HTMLInputElement).value.trim();
    if (detectedCasparDir.value && filename) {
        localState.value.casparConfigPath = `${detectedCasparDir.value}/${filename}`;
    }
};

async function launchBrowserStudio() {
    try {
        const baseDir = detectedCasparDir.value;
        const templatePath = baseDir ? `${baseDir}/template` : null;
        const opened = await invoke<{ deploy_error?: string | null }>('open_cg_studio_in_browser', {
            templatePath
        });
        if (opened?.deploy_error) showToast('CG Studio is open, but the graphics did not reach CasparCG.', 'error', opened.deploy_error);
    } catch (e) {
        // The fallback used to open the template straight off the dev server,
        // without the studio bridge's per-launch token. CG Studio came up
        // looking fine and then failed at Save & Deploy with "token missing",
        // which reads like a bug in the deploy rather than a bug in how the
        // window was opened. Better to say what went wrong here.
        console.error('Failed to open CG Studio via the studio bridge:', e);
        showToast('Could not open CG Studio.', 'error', describeErrorMessage(e, ''));
    }
}

/** New keys typed here. They go to Rust on Save and are never part of the settings store. */
const noKeys = (): Record<SecretId, string> => ({ ingestorApiToken: '', aiApiKey: '' });
const keyDrafts = ref(noKeys());

// Local shadow state so we don't mutate Pinia instantly on every keystroke
const localState = ref({
    localMediaPath: '',
    ffmpegBinPath: '',
    debugMode: false,
    theme: DEFAULT_THEME_ID as ThemeId,
    uiScale: 'comfortable' as 'standard' | 'comfortable' | 'large',
    qcSensitivity: 'production' as 'strict' | 'production' | 'lenient',
    decklinkOutputName: '',
    decklinkOutputDevice: 0,
    decklinkInputDevice: 0,
    decklinkInputFormat: '1080i5000',
    liveInputSourceName: '',
    casparConfigPath: '',
    casparOscPort: 6250,
    casparcgExecutablePath: '',
    casparcgConfigFilename: 'casparcg.config',
    casparAutoStart: false,
    casparKeepAliveOnExit: true,
    casparAutoRelaunchOnCrash: true,
    playoutProfile: 'PAL_1080I50' as 'PAL_1080I50' | 'PAL_1080P25',
    transitionFrames: 2,
    prerollFrames: 2,
    autoResumeAfterRestart: true,
    playoutAutoRestart: true,
    relaunchResumeWithinS: 30,
    relaunchJoinWithinMin: 30,
    relaunchCountdownS: 10,
    forkQueueDepth: 2,
    forkFallbackClip: 'playout/emergency',
    forkStallTicks: 50,
    forkFillerFolder: '',
    forkFillerShuffle: true,
    forkFillOnDry: true,
    lookAheadRows: 5,
    lookAheadMinutes: 30,
    ingestorApiBaseUrl: '',
    aiProvider: 'anthropic' as const,
    aiModel: 'claude-opus-5',
    aiEffort: 'medium' as 'low' | 'medium' | 'high' | 'xhigh' | 'max',
    aiMonthlyCapUsd: 0,
    recycleBinAutoPurge: 'disabled' as 'disabled' | '1week' | '2weeks' | '3weeks' | '1month',
    
    // CG settings. The per-rating PNG paths, the five layout positions,
    // complianceRenderMode, cgCrawlPosition, cg.stationIdPath and logosPath are
    // gone (§12.4): they drove the legacy PNG overlay path, which caspar.ts no
    // longer takes. Geometry, colours and SVGs now come from cgAdvisoryConfig,
    // authored in CG Studio and applied on deploy.
    cg: {
        stationIdEnabled: true,
    },

    // CG Templates & Crawl
    cgCrawlTemplate: 'playout/crawl',
    cgCrawlText: '',
    cgExplanationTemplate: 'playout/advisory',
    cgAdvisoryConfig: { ...DEFAULT_CG_ADVISORY_CONFIG } as CgAdvisoryTemplateConfig
});


// Settings → Performance. Rust keeps these, not the settings store, so they have a draft of their own.
const performanceDraft = ref<{ profile: ProfileId; modules: AppModules }>({
    profile: appProfile.value.profile,
    modules: { ...appProfile.value.modules },
});
const mapPerformance = () => {
    const { profile, modules } = appProfile.value;
    performanceDraft.value = { profile, modules: { ...modules } };
};
watch(appProfile, mapPerformance);
const performanceChanged = computed(() => {
    const { profile, modules } = appProfile.value;
    return snapshotOf(performanceDraft.value) !== snapshotOf({ profile, modules: { ...modules } });
});
const PROFILES: { value: ProfileId; title: string; description: string }[] = [
    { value: 'light', title: 'Light', description: 'Everything works, without blur and motion in this window. For a PC with little to spare.' },
    { value: 'normal', title: 'Normal', description: 'The window as you know it.' },
    { value: 'full', title: 'Full', description: 'For a strong PC. Today the same as Normal; heavier parts will use it.' },
];
const profileOptions = computed(() => PROFILES.map((option) => ({
    ...option,
    ...(option.value === appProfile.value.suggested ? { badge: 'Suits this PC' } : {}),
})));

// MEDIA-FALLBACK-HANDOFF AE-1: Settings → Media → Media root.
const mediaRootDraft = computed({
    get: () => localState.value.localMediaPath,
    set: (value: string) => { localState.value.localMediaPath = value; },
});
const mediaRootUi = useMediaRootSettings(mediaRootDraft, () => settings.localMediaPath);
watch(activeSection, (section) => {
    if (section === 'media') void mediaRootUi.verify();
}, { immediate: true });

const engineModeLabel = computed(() => {
    switch (engineMode.value) {
        case 'fork': return 'The connected server is the fork.';
        case 'stock': return 'The connected server is stock CasparCG, so they are not used.';
        default: return 'No server connected yet.';
    }
});

const isDeployingTemplates = ref(false);
const deployTemplatesFromSettings = async () => {
    isDeployingTemplates.value = true;
    try {
        const baseDir = detectedCasparDir.value;
        const templatePath = baseDir ? `${baseDir}/template` : null;

        const res = await invoke<{ template_dir: string; deployed: string[]; skipped: string[]; failed: string[] }>('deploy_caspar_templates', {
            templatePath,
            // The fork's fallback slate goes next to the clips.
            mediaPath: localState.value.localMediaPath || null,
            overwrite: true
        });

        // Ensure cgExplanationTemplate is reset to playout/advisory if it was legacy/invalid
        if (!localState.value.cgExplanationTemplate || localState.value.cgExplanationTemplate === 'testdada' || localState.value.cgExplanationTemplate === 'playout/explanation') {
            localState.value.cgExplanationTemplate = 'playout/advisory';
        }

        try {
            const preset = await invoke<any>('get_studio_default_preset');
            if (preset) {
                settings.updateCgAdvisoryFromDeployedPreset(preset);
                localState.value.cgAdvisoryConfig = {
                    ...DEFAULT_CG_ADVISORY_CONFIG,
                    ...(settings.cgAdvisoryConfig || {}),
                };
            }
        } catch (_) {}

        // Auto-refresh Layer 32 so changes take effect immediately with latest preset styling
        await getActivePlayoutService().reloadComplianceTemplate?.();
        // F4: the default slate exists only now; re-arm the fork's fallback.
        void afterTemplatesDeployed();

        if (res.failed?.length) showToast('The graphics are installed, but not every file was written.', 'error', res.failed.join('\n'));

        await message(`Broadcast CG Templates deployed successfully!\n\nTarget Directory:\n${res.template_dir}\n\nFiles Deployed:\n• ${res.deployed.join('\n• ')}\n\n(On-air graphics have been refreshed automatically without server restart)`, {
            title: 'Broadcast CG Studio',
            kind: 'info'
        });
    } catch (e: any) {
        console.error('Failed to deploy templates:', e);
        await message(describeErrorMessage(e, 'Could not deploy the CG templates.'), {
            title: 'Template Deployment Error',
            kind: 'error'
        });
    } finally {
        isDeployingTemplates.value = false;
    }
};

const mapLocalState = () => {
    localState.value = {
        localMediaPath: settings.localMediaPath,
        ffmpegBinPath: settings.ffmpegBinPath,
        debugMode: settings.debugMode,
        theme: settings.theme || 'dark',
        uiScale: settings.uiScale || 'comfortable',
        qcSensitivity: settings.qcSensitivity || 'production',
        decklinkOutputName: settings.decklinkOutputName || '',
        decklinkOutputDevice: settings.decklinkOutputDevice || 0,
        decklinkInputDevice: settings.decklinkInputDevice || 0,
        decklinkInputFormat: settings.decklinkInputFormat || '1080i5000',
        liveInputSourceName: settings.liveInputSourceName,
        casparConfigPath: settings.casparConfigPath,
        casparOscPort: settings.casparOscPort,
        playoutProfile: settings.playoutProfile,
        transitionFrames: settings.transitionFrames,
        prerollFrames: settings.prerollFrames,
        autoResumeAfterRestart: settings.autoResumeAfterRestart !== false,
        playoutAutoRestart: settings.playoutAutoRestart !== false,
        relaunchResumeWithinS: settings.relaunchResumeWithinS ?? 30,
        relaunchJoinWithinMin: settings.relaunchJoinWithinMin ?? 30,
        relaunchCountdownS: settings.relaunchCountdownS ?? 10,
        forkQueueDepth: settings.forkQueueDepth ?? 2,
        forkFallbackClip: settings.forkFallbackClip ?? 'playout/emergency',
        forkStallTicks: settings.forkStallTicks ?? 50,
        forkFillerFolder: settings.forkFillerFolder ?? '',
        forkFillerShuffle: settings.forkFillerShuffle !== false,
        forkFillOnDry: settings.forkFillOnDry !== false,
        lookAheadRows: settings.lookAheadRows ?? 5,
        lookAheadMinutes: settings.lookAheadMinutes ?? 30,
        ingestorApiBaseUrl: settings.ingestorApiBaseUrl,
        aiProvider: settings.aiProvider || 'anthropic',
        aiModel: settings.aiModel || 'claude-opus-5',
        aiEffort: settings.aiEffort || 'medium',
        aiMonthlyCapUsd: settings.aiMonthlyCapUsd ?? 0,
        recycleBinAutoPurge: settings.recycleBinAutoPurge || 'disabled',
        casparcgExecutablePath: settings.casparcgExecutablePath || '',
        casparcgConfigFilename: settings.casparcgConfigFilename || 'casparcg.config',
        casparAutoStart: settings.casparAutoStart ?? false,
        casparKeepAliveOnExit: settings.casparKeepAliveOnExit ?? true,
        casparAutoRelaunchOnCrash: settings.casparAutoRelaunchOnCrash ?? true,
        
        // CG settings
        cg: {
            stationIdEnabled: settings.cg?.stationIdEnabled !== false,
        },

        // CG Templates & Crawl
        cgCrawlTemplate: settings.cgCrawlTemplate || 'playout/crawl',
        cgCrawlText: settings.cgCrawlText || '',
        cgExplanationTemplate: (settings.cgExplanationTemplate && settings.cgExplanationTemplate !== 'testdada' && settings.cgExplanationTemplate !== 'playout/explanation')
            ? settings.cgExplanationTemplate
            : 'playout/advisory',
        cgAdvisoryConfig: {
            ...DEFAULT_CG_ADVISORY_CONFIG,
            ...(settings.cgAdvisoryConfig || {})
        }
    };

    if (!localState.value.casparConfigPath) {
        if (settings.casparConfigPath) {
            localState.value.casparConfigPath = settings.casparConfigPath;
        } else if (localState.value.casparcgExecutablePath) {
            syncCasparDerivedPaths(localState.value.casparcgExecutablePath);
        }
    }
};

// Only the newest check may write the result: a slow answer for a half-typed
// path must not overwrite the answer for the finished one.
let validationGeneration = 0;

const validateCasparExe = async (path: string) => {
    const generation = ++validationGeneration;
    if (!path.trim()) {
        validationInfo.value = null;
        isValidating.value = false;
        return;
    }
    isValidating.value = true;
    try {
        const info = await validateCasparExecutablePath(path);
        if (generation === validationGeneration) validationInfo.value = info;
    } catch {
        if (generation === validationGeneration) validationInfo.value = null;
    } finally {
        if (generation === validationGeneration) isValidating.value = false;
    }
};

/**
 * PERF-PLAN PR F: every keystroke used to stat the path in Rust. The check
 * waits until typing pauses; the derived paths below still follow at once.
 */
const EXECUTABLE_VALIDATION_DEBOUNCE_MS = 300;
let executableValidationTimer: ReturnType<typeof setTimeout> | null = null;

const onExecutableInput = (e: Event) => {
    const val = (e.target as HTMLInputElement).value;
    if (executableValidationTimer) clearTimeout(executableValidationTimer);
    executableValidationTimer = setTimeout(() => {
        executableValidationTimer = null;
        validateCasparExe(val);
    }, EXECUTABLE_VALIDATION_DEBOUNCE_MS);
    syncCasparDerivedPaths(val);
};

const handleStartServerFromSettings = async () => {
    try {
        await startCasparServer();
        if (isStopping.value || processState.value === 'stopped') return; // Stop was pressed meanwhile.
        await getActivePlayoutService().connect().catch(() => {});
    } catch (e) {
        await message(describeErrorMessage(e, 'Could not start the CasparCG server.'), {
            title: 'CasparCG Server Error',
            kind: 'error'
        });
    }
};

const handleStopServerFromSettings = async () => {
    const confirmed = await ask("Are you sure you want to stop the CasparCG server? Any active on-air playback will be halted.", {
        title: 'Stop CasparCG Server',
        kind: 'warning'
    });
    if (!confirmed) return;
    try {
        // Not forced: EXIT first, so the outputs close cleanly.
        await stopCasparServer(false, getActivePlayoutService());
    } catch (e) {
        await message(describeErrorMessage(e, 'Could not stop the CasparCG server.'), {
            title: 'CasparCG Server Error',
            kind: 'error'
        });
    }
};

const handleRestartServerFromSettings = async () => {
    const confirmed = await ask("Restart CasparCG server? On-air playback will momentarily restart.", {
        title: 'Restart CasparCG Server',
        kind: 'warning'
    });
    if (!confirmed) return;
    try {
        await restartCasparServer();
        if (isStopping.value || processState.value === 'stopped') return; // Stop was pressed meanwhile.
        const service = getActivePlayoutService();
        await service.connect().catch((err) => console.warn('[Settings] Connect after restart:', err));
    } catch (e) {
        await message(describeErrorMessage(e, 'Could not restart the CasparCG server.'), {
            title: 'CasparCG Server Error',
            kind: 'error'
        });
    }
};

let templateDeployedUnlisten: UnlistenFn | null = null;
let stationLogoUnlisten: UnlistenFn | null = null;

const refreshStudioPresetState = async () => {
    try {
        const defaultPreset = await invoke<any>('get_studio_default_preset');
        if (defaultPreset) {
            settings.updateCgAdvisoryFromDeployedPreset(defaultPreset);
            localState.value.cgAdvisoryConfig = {
                ...DEFAULT_CG_ADVISORY_CONFIG,
                ...(settings.cgAdvisoryConfig || {}),
            };
            forkGraphicsChanged();
        }
    } catch (err) {
        console.warn('[Settings] Failed to fetch studio default preset:', err);
    }
};

const onWindowFocus = () => {
    refreshStudioPresetState();
};

// Audit T1-10: the component stays mounted for the app's lifetime, so the
// local shadow state was captured once at launch. Saving later wrote that
// stale snapshot over live store values (e.g. reverting an active crawl).
// Re-map from the store every time the dialog opens.
watch(
    () => props.isOpen,
    (open) => {
        if (open) {
            mapLocalState();
            mapPerformance();
            keyDrafts.value = noKeys();
            brandUnsaved.value = { parts: null };
            savedSnapshot.value = snapshotOf(localState.value);
            connectionProbe.value = { state: 'idle', message: '' };
            void refreshStudioPresetState();
        }
    }
);

onMounted(async () => {
    mapLocalState();
    savedSnapshot.value = snapshotOf(localState.value);
    refreshSecrets().catch((err) => console.warn('[Secrets] Could not ask for the keys:', err));
    // The settings file may have been locked when Aether opened, and read since.
    loadAppProfile().catch((err) => console.warn('[Profile] Could not read the profile:', err));
    await refreshStudioPresetState();

    try {
        templateDeployedUnlisten = await listen<any>('caspar://template-deployed', (event) => {
            if (event?.payload) {
                settings.updateCgAdvisoryFromDeployedPreset(event.payload);
                localState.value.cgAdvisoryConfig = {
                    ...DEFAULT_CG_ADVISORY_CONFIG,
                    ...(settings.cgAdvisoryConfig || {}),
                };
            } else {
                refreshStudioPresetState();
            }
        });
    } catch (err) {
        console.warn('[Settings] Failed to register template-deployed listener:', err);
    }
    try {
        // Also here: this window saves the whole of cgAdvisoryConfig, and would put the old logo back.
        stationLogoUnlisten = await listen<StationLogo>(STATION_LOGO_EVENT, ({ payload }) => {
            settings.setStationLogo(payload);
            const { customLogoSvgPath, customLogoImage } = payload;
            localState.value.cgAdvisoryConfig = { ...localState.value.cgAdvisoryConfig, customLogoSvgPath, customLogoImage };
        });
    } catch (err) {
        console.warn('[Settings] Failed to register the station logo listener:', err);
    }

    window.addEventListener('focus', onWindowFocus);

    if (localState.value.casparcgExecutablePath) {
        validateCasparExe(localState.value.casparcgExecutablePath);
    }

});

onUnmounted(() => {
    if (executableValidationTimer) {
        clearTimeout(executableValidationTimer);
        executableValidationTimer = null;
    }
    if (templateDeployedUnlisten) {
        templateDeployedUnlisten();
        templateDeployedUnlisten = null;
    }
    if (stationLogoUnlisten) {
        stationLogoUnlisten();
        stationLogoUnlisten = null;
    }
    window.removeEventListener('focus', onWindowFocus);
});

/* ---------------------------------------------------------------- §4.3 ----
 * Behaviours the dialog did not have: a live preview, a dirty state, and any
 * feedback at all on Save.
 * ------------------------------------------------------------------------ */

/** Snapshot taken whenever the dialog opens; `isDirty` is measured against it. */
const savedSnapshot = ref('');

const snapshotOf = (value: unknown) => JSON.stringify(value);

const isDirty = computed(() => snapshotOf(localState.value) !== savedSnapshot.value || performanceChanged.value || SECRET_IDS.some((id) => keyDrafts.value[id]));

/* --- Appearance (§5.2: the cards and their swatches come from the registry) - */

const themeOptions = (THEMES as readonly ThemeDefinition[]).map((theme) => ({
    value: theme.id as string,
    title: theme.title,
    ...(theme.badge ? { badge: theme.badge } : {}),
    description: theme.description,
}));

const swatchFor = (id: string) =>
    (THEMES as readonly ThemeDefinition[]).find((theme) => theme.id === id)?.swatch ?? THEMES[0].swatch;

/**
 * UI F-07: theme and density changed `localState` only, so the operator had to
 * Save and reopen the dialog to see a theme. They now apply to the document the
 * moment they change, and Cancel puts the previous pair back.
 *
 * This writes the same body class and data attribute the App.vue watcher does
 * -- literally the same functions, since §2.1 moved both into `lib/theme.ts`;
 * once Save commits the value to the store, that watcher takes over again.
 */
watch(() => localState.value.theme, (theme) => applyTheme(theme));
watch(() => localState.value.uiScale, (scale) => applyUiScale(scale));

/** Puts the document back to whatever the store still holds. */
const revertAppearancePreview = () => {
    applyTheme(settings.theme);
    applyUiScale(settings.uiScale);
};

/* --- Validation (§4.3). Shown at the field, not in a modal wall of text. --- */

const apiUrlError = computed(() => {
    const value = localState.value.ingestorApiBaseUrl.trim();
    if (!value) return 'Required — the library cannot load without it.';
    if (!/^https?:\/\/[^\s]+$/i.test(value)) return 'Must start with http:// or https://';
    return '';
});

const oscPortError = computed(() => {
    const port = Number(localState.value.casparOscPort);
    if (!Number.isFinite(port) || port < 1 || port > 65535) return 'Must be a port between 1 and 65535.';
    return '';
});

/* --- AE-2: the fork's fallback must live on a local disk --- */

interface LocalPathCheck { local: boolean; kind: string; reason: string | null }
const fallbackClipError = ref('');
const looksLikeNetworkPath = (value: string) => /^(\\\\|\/\/)/.test(value.trim());
const checkLocalPath = async (value: string): Promise<string> => {
    const trimmed = value.trim();
    if (!trimmed || (!isAbsoluteClipPath(trimmed) && !looksLikeNetworkPath(trimmed))) return '';
    try {
        const check = await invoke<LocalPathCheck>('check_local_media_path', { path: trimmed });
        return check.local ? '' : (check.reason || 'Not a local disk');
    } catch (error) {
        return String((error as any)?.message ?? error);
    }
};
watch(() => localState.value.forkFallbackClip, async (value) => {
    const error = await checkLocalPath(value || '');
    if ((localState.value.forkFallbackClip || '') === (value || '')) fallbackClipError.value = error;
}, { immediate: true });

const pickFallbackClip = async () => {
    const current = (localState.value.forkFallbackClip || '').trim();
    const selection = await open({
        title: 'Choose the fallback clip (local disk)',
        multiple: false,
        directory: false,
        defaultPath: isAbsoluteClipPath(current) ? current : undefined,
        filters: [
            { name: 'Video and stills', extensions: ['mov', 'mp4', 'mxf', 'mkv', 'avi', 'm4v', 'mpg', 'ts', 'webm', 'png', 'jpg', 'jpeg', 'tga'] },
            { name: 'All Files', extensions: ['*'] },
        ],
    });
    if (!selection || Array.isArray(selection)) return;
    const error = await checkLocalPath(selection);
    if (error) {
        await message(`${selection}\n\n${error}.`, { title: 'Fallback clip', kind: 'warning' });
        return;
    }
    localState.value.forkFallbackClip = selection.replace(/\\/g, '/');
};

/* --- AE-4: the filler folder, local disk only --- */
const fillerFolderError = ref('');
watch(() => localState.value.forkFillerFolder, async (value) => {
    const error = await checkLocalPath(value || '');
    if ((localState.value.forkFillerFolder || '') === (value || '')) fillerFolderError.value = error;
}, { immediate: true });

const pickFillerFolder = async () => {
    const current = (localState.value.forkFillerFolder || '').trim();
    const selection = await open({
        title: 'Choose the filler folder (local disk)',
        multiple: false,
        directory: true,
        defaultPath: isAbsoluteClipPath(current) ? current : undefined,
    });
    if (!selection || Array.isArray(selection)) return;
    const error = await checkLocalPath(selection);
    if (error) {
        await message(`${selection}\n\n${error}.`, { title: 'Filler folder', kind: 'warning' });
        return;
    }
    localState.value.forkFillerFolder = selection.replace(/\\/g, '/');
};

const keyError = computed(() => SECRET_IDS.every((id) => isKey(keyDrafts.value[id])) ? '' : 'A key is one word.');

const validationErrors = computed(() => [keyError.value, apiUrlError.value, oscPortError.value, fallbackClipError.value, fillerFolderError.value].filter(Boolean));

const canSave = computed(() => isDirty.value && validationErrors.value.length === 0);

/* --- Ingestor test connection (§4.2, Media & ingest) --- */

type ConnectionProbe = { state: 'idle' | 'testing' | 'ok' | 'warn' | 'fail'; message: string };
const connectionProbe = ref<ConnectionProbe>({ state: 'idle', message: '' });

const testIngestorConnection = async () => {
    if (apiUrlError.value) {
        connectionProbe.value = { state: 'fail', message: apiUrlError.value };
        return;
    }
    connectionProbe.value = { state: 'testing', message: 'Contacting the Ingestor…' };
    try {
        const healthy = await invoke<boolean>('check_ingestor_health', {
            apiBaseUrlOverride: localState.value.ingestorApiBaseUrl.trim(),
        });
        connectionProbe.value = healthy
            ? { state: 'ok', message: 'Reachable.' }
            : { state: 'warn', message: 'Answered, but reported itself unhealthy. Check the Ingestor logs.' };
    } catch (e) {
        const described = describeError(e, 'Could not reach the Ingestor.');
        // An auth rejection still proves the service is up, which is a
        // different problem from an unreachable host — say which.
        connectionProbe.value = {
            state: described.kind === 'auth' ? 'warn' : 'fail',
            message: described.message,
        };
    }
};

/* --- Layout reset (§4.2, Advanced) --- */

const resetPanelLayout = () => {
    // Library width, the folded library and the folder tree split, live.
    resetSharedPanelLayout();
    showToast('Panel sizes reset.', 'info');
};

const isSaving = ref(false);

const saveSettings = async () => {
    if (!canSave.value || isSaving.value) return;
    isSaving.value = true;
    try {
        // First what can fail, so that a problem stops the save with the dialog still open.
        for (const id of SECRET_IDS) {
            if (!keyDrafts.value[id]) continue;
            await setSecret(id, keyDrafts.value[id]);
            keyDrafts.value[id] = '';
        }
        if (performanceChanged.value) await saveAppProfile(performanceDraft.value);
    } catch (e) {
        isSaving.value = false;
        showToast('The settings were not saved.', 'error', describeErrorMessage(e, 'Could not write them.'));
        return;
    }
    try {
        const latestPreset = await invoke<any>('get_studio_default_preset');
        if (latestPreset) {
            settings.updateCgAdvisoryFromDeployedPreset(latestPreset);
            localState.value.cgAdvisoryConfig = {
                ...DEFAULT_CG_ADVISORY_CONFIG,
                ...(settings.cgAdvisoryConfig || {}),
            };
        }
    } catch (_) {}

    settings.updateSettings(localState.value);
    let graphicsProblem = '';
    try {
        await invoke('save_studio_default_preset', { preset: localState.value.cgAdvisoryConfig });
    } catch (err) {
        console.warn('[Settings] Failed to persist studio default preset on save:', err);
        graphicsProblem = rawErrorText(err) || 'The graphics did not reach CasparCG.';
    }
    try {
        await invoke('configure_caspar_osc_listener', { port: localState.value.casparOscPort });
    } catch {}
    // Fork engine only; a no-op on a stock engine or while disconnected.
    await applyForkFallbackSettings().catch(() => {});
    forkGraphicsChanged();
    fallbackSettingsChanged();

    // UI F-07: Save used to close the dialog silently, so there was no way to
    // tell a save from a mis-click on Cancel.
    savedSnapshot.value = snapshotOf(localState.value);
    isSaving.value = false;
    if (graphicsProblem) showToast(`Settings saved, but not the graphics. ${graphicsProblem}`, 'error');
    else if (!brandUnsaved.value.parts) showToast('Settings saved');
    if (brandUnsaved.value.parts) {
        // Closing now would drop them.
        showToast(t('brand.settingsSavedNotKit'), 'warning');
        activeSection.value = 'graphics';
        // With a search in the rail, the button of the section may not be there.
        sectionFilter.value = '';
        // Save is off now, and on the body the keys would belong to the rundown.
        await nextTick();
        moveFocus(modalBodyRef.value?.parentElement?.querySelector<HTMLElement>('.settings-tab-btn.active') ?? null);
        return;
    }
    emit('close');
};

const discardAndClose = () => {
    // Put the document back before dropping the draft, or a previewed theme
    // would survive a Cancel.
    revertAppearancePreview();
    mapLocalState();
    mapPerformance();
    keyDrafts.value = noKeys();
    brandUnsaved.value = { parts: null };
    savedSnapshot.value = snapshotOf(localState.value);
    emit('close');
};

/** Ctrl/Cmd+S saves, scoped to this dialog. */
const onModalKeyDown = (event: KeyboardEvent) => {
    if ((event.ctrlKey || event.metaKey) && (event.key === 's' || event.key === 'S')) {
        event.preventDefault();
        event.stopPropagation();
        void saveSettings();
    }
};

const emptyBinFromSettings = async () => {
    const confirmed = await ask("Are you sure you want to permanently purge all items from the Recycle Bin? This will delete all physical mezzanine files on disk and all database records for soft-deleted assets.", {
        title: 'Empty Recycle Bin',
        kind: 'warning'
    });
    if (!confirmed) return;
    try {
        const outcome = normalizePurgeOutcome(
            await invoke<unknown>('purge_ingestor_recycle_bin', { apiBaseUrlOverride: null })
        );
        const note = describePurgeOutcome(outcome, 'the Recycle Bin');
        if (note) {
            await message(`Recycle Bin emptied with warnings.\n\n${note}`, {
                title: 'Recycle Bin',
                kind: 'warning'
            });
        } else {
            await message("Recycle Bin successfully emptied.", {
                title: 'Recycle Bin',
                kind: 'info'
            });
        }
    } catch (e) {
        await message(describeErrorMessage(e, 'Could not empty the Recycle Bin.'), {
            title: 'Recycle Bin Error',
            kind: 'error'
        });
    }
};

const pickPath = async (target: 'media' | 'ffmpeg-bin' | 'caspar-config' | 'caspar-exe' | 'cg-advisory-template' | 'cg-crawl-template') => {
    const isDirectory = target === 'media' || target === 'ffmpeg-bin';
    const isConfigFile = target === 'caspar-config';
    const isExeFile = target === 'caspar-exe';
    const isTemplateFile = target === 'cg-advisory-template' || target === 'cg-crawl-template';

    const defaultPath = (() => {
        if (target === 'media') return localState.value.localMediaPath;
        if (target === 'ffmpeg-bin') return localState.value.ffmpegBinPath;
        if (target === 'caspar-config') return localState.value.casparConfigPath;
        if (target === 'caspar-exe') return localState.value.casparcgExecutablePath;
        if (target === 'cg-advisory-template') return localState.value.cgExplanationTemplate;
        return localState.value.cgCrawlTemplate;
    })();

    let filters = undefined;
    let title = 'Choose File';
    if (isDirectory) {
        title = 'Choose Folder';
        filters = undefined;
    } else if (isExeFile) {
        title = 'Choose casparcg.exe';
        filters = [
            { name: 'CasparCG Executable', extensions: ['exe'] },
            { name: 'All Files', extensions: ['*'] }
        ];
    } else if (isConfigFile) {
        title = 'Choose casparcg.config';
        filters = [
            { name: 'CasparCG Config', extensions: ['config', 'xml'] },
            { name: 'All Files', extensions: ['*'] }
        ];
    } else if (isTemplateFile) {
        title = 'Choose HTML / Flash CG Template';
        filters = [
            { name: 'HTML5 & Flash Templates', extensions: ['html', 'htm', 'ft'] },
            { name: 'All Files', extensions: ['*'] }
        ];
    } else {
        title = 'Choose Image File';
        filters = [
            { name: 'Image Files', extensions: ['png', 'jpg', 'jpeg', 'svg', 'webp'] },
            { name: 'All Files', extensions: ['*'] }
        ];
    }

    const selection = await open({
        title,
        multiple: false,
        directory: isDirectory,
        defaultPath: defaultPath || undefined,
        filters
    });

    if (!selection || Array.isArray(selection)) return;

    if (target === 'media') localState.value.localMediaPath = selection;
    else if (target === 'ffmpeg-bin') localState.value.ffmpegBinPath = selection;
    else if (target === 'caspar-config') localState.value.casparConfigPath = selection;
    else if (target === 'caspar-exe') {
        localState.value.casparcgExecutablePath = selection;
        validateCasparExe(selection);
        syncCasparDerivedPaths(selection);
    }
    else if (target === 'cg-advisory-template') {
        // If file is selected, simplify relative path if inside a template directory
        const normalized = selection.replace(/\\/g, '/');
        const match = normalized.match(/template\/(.+?)(\.html|\.htm|\.ft)?$/i);
        localState.value.cgExplanationTemplate = match ? match[1]! : selection;
    }
    else if (target === 'cg-crawl-template') {
        const normalized = selection.replace(/\\/g, '/');
        const match = normalized.match(/template\/(.+?)(\.html|\.htm|\.ft)?$/i);
        localState.value.cgCrawlTemplate = match ? match[1]! : selection;
    }
};

const openTemplateDir = async () => {
    try {
        const baseDir = detectedCasparDir.value;
        const templatePath = baseDir ? `${baseDir}/template` : null;
        const path = await invoke<string>('open_template_directory', {
            templatePath
        });
        console.info('[Settings] Opened template directory:', path);
    } catch (e) {
        await message(describeErrorMessage(e, 'Could not open that folder.'), {
            title: 'Open Directory Error',
            kind: 'error'
        });
    }
};
</script>

<template>
  <BaseModal
    :open="isOpen"
    size="lg"
    title="Settings"
    :dirty="isDirty || !!brandUnsaved.parts"
    dirty-prompt="Discard unsaved settings?"
    @close="discardAndClose"
  >
    <div class="settings-layout" @keydown="onModalKeyDown">
      <!-- UI §4.1: left rail. Class pinned by SettingsModalConfirmation.test.ts. -->
      <nav class="settings-rail" aria-label="Settings sections">
        <div class="rail-filter">
          <AppIcon class="rail-filter-icon" name="search" />
          <input
            v-model="sectionFilter"
            class="input rail-filter-input"
            type="search"
            placeholder="Find a setting…"
            aria-label="Find a setting"
            data-testid="settings-search"
            @keydown.enter.prevent="goToFirstHit"
          />
        </div>
        <button
          v-for="item in railItems"
          :key="item.key"
          type="button"
          class="settings-tab-btn"
          :class="{ active: isRailItemActive(item), 'is-hit': !!item.target }"
          :aria-current="isRailItemActive(item) ? 'true' : undefined"
          @click="selectRailItem(item)"
        >
          <AppIcon v-if="item.icon" :name="item.icon" />
          <span class="rail-item-text">
            <span class="rail-item-label">{{ item.label }}</span>
            <span v-if="item.sub" class="rail-item-sub">{{ item.sub }}</span>
          </span>
        </button>
        <p v-if="isSearching && !railItems.length" class="rail-empty">No setting matches “{{ sectionFilter }}”.</p>
      </nav>

      <div class="settings-pane custom-scroll" ref="modalBodyRef">
        <!-- ============================================ Appearance ==== -->
        <div v-if="activeSection === 'appearance'">
          <section class="settings-section">
            <h3 class="section-title">Theme</h3>
            <p class="section-hint">Applies immediately. Cancel puts the previous theme back.</p>
            <RadioCardGroup v-model="localState.theme" label="Theme" :options="themeOptions">
              <template #preview="{ option }">
                <span class="theme-swatch" aria-hidden="true">
                  <span class="swatch-chip" :style="{ background: swatchFor(option.value).panel }"></span>
                  <span class="swatch-chip" :style="{ background: swatchFor(option.value).row }"></span>
                  <span class="swatch-chip swatch-accent" :style="{ background: swatchFor(option.value).accent }"></span>
                </span>
              </template>
            </RadioCardGroup>
          </section>

          <section class="settings-section">
            <h3 class="section-title">Density</h3>
            <p class="section-hint">Sets row heights and text size across the whole app.</p>
            <RadioCardGroup
              v-model="localState.uiScale"
              label="Density"
              :options="[
                { value: 'standard', title: 'Standard', badge: 'Dense', description: '36 px rundown rows and smaller type — fits the most on a laptop screen.' },
                { value: 'comfortable', title: 'Comfortable', badge: 'Recommended', description: '40 px rows — the default for a desk monitor.' },
                { value: 'large', title: 'Large', badge: 'Wall monitor', description: '48 px rows, larger type and bigger targets.' }
              ]"
            />
          </section>

          <!-- These two are not part of Save and Cancel: they change at once. -->
          <section class="settings-section">
            <h3 class="section-title">Γλώσσα / Language</h3>
            <p class="section-hint language-hint">{{ t('settings.languageHint') }} {{ t('settings.languageProgress') }}</p>
            <SegmentedControl
              v-model="settings.locale"
              label="Γλώσσα / Language"
              :options="[{ value: 'el', label: 'Ελληνικά' }, { value: 'en', label: 'English' }]"
            />
          </section>

          <section class="settings-section">
            <h3 class="section-title">Μπάρα γραφικών / Graphics bar</h3>
            <p class="section-hint">{{ t('settings.graphicsBarHint') }}</p>
            <SegmentedControl
              :model-value="settings.graphicsBarView"
              :label="t('bar.title')"
              :options="[
                { value: 'closed', label: t('settings.barClosed') },
                { value: 'names', label: t('settings.barNames') },
                { value: 'pictures', label: t('settings.barPictures') }
              ]"
              @update:model-value="setGraphicsBarView"
            />
          </section>
        </div>

        <!-- ======================================== Playout engine ==== -->
        <div v-if="activeSection === 'playout'">
          <section class="settings-section">
            <div class="section-head">
              <h3 class="section-title">CasparCG server</h3>
              <div class="section-head-status">
                <span class="instance-role-badge" :class="isPrimaryInstance ? 'role-primary' : 'role-monitor'">
                  {{ isPrimaryInstance ? 'Primary supervisor' : 'Monitor (read-only)' }}
                </span>
                <span class="process-state-badge" :class="'state-' + processState">
                  {{ processStatus?.pid ? `PID ${processStatus.pid} · ${processState}` : processState }}
                </span>
              </div>
            </div>
            <p class="section-hint">
              Point at the CasparCG folder or executable. Config, media, templates and logs are detected from it.
            </p>

            <div class="field">
              <label class="field-label" for="caspar-exe">Server location</label>
              <div class="input-with-button">
                <input
                  id="caspar-exe"
                  v-model="localState.casparcgExecutablePath"
                  class="input"
                  type="text"
                  placeholder="C:/CasparCG/casparcg.exe or D:/casparcg-server"
                  @input="onExecutableInput"
                />
                <BaseButton variant="secondary" icon="folder-open" label="Browse" @click="pickPath('caspar-exe')">Browse</BaseButton>
              </div>
              <p v-if="validationInfo" class="field-hint" :class="validationInfo.isValid ? 'is-ok' : 'is-bad'">
                {{ validationInfo.message }}
              </p>
            </div>

            <dl v-if="detectedCasparDir" class="env-list">
              <div class="env-row"><dt>Installation root</dt><dd class="mono">{{ detectedCasparDir }}</dd></div>
              <div class="env-row"><dt>Config file</dt><dd class="mono">{{ localState.casparConfigPath || (detectedCasparDir + '/casparcg.config') }}</dd></div>
              <div class="env-row"><dt>Media directory</dt><dd class="mono">{{ localState.localMediaPath || (detectedCasparDir + '/media') }}</dd></div>
              <div class="env-row"><dt>Templates directory</dt><dd class="mono">{{ detectedCasparDir }}/template/playout</dd></div>
              <div class="env-row"><dt>Logs directory</dt><dd class="mono">{{ detectedCasparDir }}/log</dd></div>
            </dl>

            <div class="field">
              <label class="field-label" for="caspar-config-name">Config filename</label>
              <input
                id="caspar-config-name"
                v-model="localState.casparcgConfigFilename"
                class="input"
                type="text"
                placeholder="casparcg.config"
                @input="onConfigFilenameInput"
              />
              <p class="field-hint">Lets several channel configurations live in one folder.</p>
            </div>

            <div class="server-actions">
              <BaseButton
                variant="primary"
                icon="play"
                :loading="isStarting"
                :disabled="!isPrimaryInstance || processState === 'starting' || processState === 'operational' || processState === 'external_running'"
                @click="handleStartServerFromSettings"
              >Start Server</BaseButton>
              <BaseButton
                variant="danger"
                icon="stop"
                :loading="isStopping"
                :disabled="!isPrimaryInstance || (!isStarting && (processState === 'stopped' || processState === 'unconfigured'))"
                @click="handleStopServerFromSettings"
              >Stop Server</BaseButton>
              <BaseButton
                variant="secondary"
                icon="refresh"
                :disabled="!isPrimaryInstance || isStarting || isStopping || processState === 'stopped' || processState === 'unconfigured'"
                @click="handleRestartServerFromSettings"
              >Restart Server</BaseButton>
            </div>
          </section>

          <section class="settings-section">
            <h3 class="section-title">Supervision</h3>
            <label class="check-row">
              <input v-model="localState.casparAutoStart" type="checkbox" />
              <span>Start the server when Aether launches</span>
            </label>
            <label class="check-row">
              <input v-model="localState.casparKeepAliveOnExit" type="checkbox" />
              <span>Leave the server running when Aether exits (24/7 continuity)</span>
            </label>
            <label class="check-row">
              <input v-model="localState.casparAutoRelaunchOnCrash" type="checkbox" />
              <span>Relaunch the server after a crash, with crash-loop protection</span>
            </label>
            <label class="check-row">
              <input v-model="localState.autoResumeAfterRestart" type="checkbox" />
              <span>Resume the clip from its crash-time position after a restart</span>
            </label>
          </section>

          <section class="settings-section">
            <h3 class="section-title">PlayOut recovery</h3>
            <label class="check-row">
              <input v-model="localState.playoutAutoRestart" type="checkbox" />
              <span>Restart Aether automatically after it crashes or hangs (paused during a crash loop)</span>
            </label>
            <p class="field-hint">
              After a restart with the channel stopped, Aether offers a plan and runs it when the countdown ends.
            </p>
            <div class="field">
              <label class="field-label" for="relaunch-resume">Resume the interrupted clip if off air for less than (s)</label>
              <input id="relaunch-resume" v-model.number="localState.relaunchResumeWithinS" class="input" type="number" min="0" max="3600" />
            </div>
            <div class="field">
              <label class="field-label" for="relaunch-join">Otherwise join the schedule if off air for less than (min)</label>
              <input id="relaunch-join" v-model.number="localState.relaunchJoinWithinMin" class="input" type="number" min="0" max="1440" />
              <p class="field-hint">Longer outages always wait for the operator.</p>
            </div>
            <div class="field">
              <label class="field-label" for="relaunch-countdown">Countdown before the plan runs by itself (s)</label>
              <input id="relaunch-countdown" v-model.number="localState.relaunchCountdownS" class="input" type="number" min="0" max="120" />
              <p class="field-hint">0 always waits for the operator. The as-run journal is in the app data folder under <span class="mono">recovery/</span>.</p>
            </div>
          </section>

          <section class="settings-section">
            <h3 class="section-title">PlayOut fork engine</h3>
            <p class="field-hint">
              These apply when the server is the PlayOut fork of CasparCG: the engine plays the queued rows by itself and reports each cut. {{ engineModeLabel }}
            </p>
            <div class="field">
              <label class="field-label" for="fork-queue-depth">Rows queued behind the on-air clip</label>
              <input id="fork-queue-depth" v-model.number="localState.forkQueueDepth" class="input" type="number" min="1" max="8" />
              <p class="field-hint">Each queued clip keeps a decoder open. 2 covers a short clip ending right after a cut.</p>
            </div>
            <div class="field">
              <label class="field-label" for="fork-fallback-clip">Fallback clip when the queue runs dry or a clip fails</label>
              <div class="input-with-button">
                <input
                  id="fork-fallback-clip"
                  v-model="localState.forkFallbackClip"
                  class="input mono"
                  :class="{ 'input--invalid': fallbackClipError }"
                  type="text"
                  placeholder="D:/fallback/slate.mov"
                />
                <BaseButton variant="secondary" icon="folder-open" data-testid="fork-fallback-browse" @click="pickFallbackClip">Browse</BaseButton>
              </div>
              <p v-if="fallbackClipError" class="field-error" data-testid="fork-fallback-error">{{ fallbackClipError }}</p>
              <p v-else class="field-hint">
                A file on a local disk, so a media-share outage cannot take it out; network drives are refused.
                <span class="mono">playout/emergency</span> (relative to the media folder) is the slate Deploy templates installs.
                Empty: no fallback clip.<template v-if="engineMode === 'stock'"> Needs the PlayOut fork.</template>
              </p>
            </div>
            <div class="field">
              <label class="field-label" for="fork-filler-folder">Filler folder</label>
              <div class="input-with-button">
                <input
                  id="fork-filler-folder"
                  v-model="localState.forkFillerFolder"
                  class="input mono"
                  :class="{ 'input--invalid': fillerFolderError }"
                  type="text"
                  placeholder="D:/fillers"
                />
                <BaseButton variant="secondary" icon="folder-open" data-testid="fork-filler-browse" @click="pickFillerFolder">Browse</BaseButton>
              </div>
              <p v-if="fillerFolderError" class="field-error" data-testid="fork-filler-error">{{ fillerFolderError }}</p>
              <p v-else class="field-hint">
                When set, CasparCG rotates this folder's clips instead of the single fallback clip, even with PlayOut
                closed. Local disk only. Empty: the fallback clip alone.<template v-if="engineMode === 'stock'"> Needs the PlayOut fork.</template>
              </p>
            </div>
            <label class="check-row">
              <input v-model="localState.forkFillerShuffle" type="checkbox" />
              <span>Play the fillers in random order (no repeat within three)</span>
            </label>
            <label class="check-row">
              <input v-model="localState.forkFillOnDry" type="checkbox" data-testid="fork-fill-on-dry" />
              <span>At the end of the rundown, stay on the fillers until a row is taken</span>
            </label>
            <div class="field">
              <label class="field-label" for="fork-stall">Stall limit (channel ticks)</label>
              <input id="fork-stall" v-model.number="localState.forkStallTicks" class="input" type="number" min="0" max="1500" />
              <p class="field-hint">A clip that delivers no frame for this long is replaced. 50 is 2 s at 1080i50; 0 turns the check off.</p>
            </div>
          </section>

          <section class="settings-section">
            <h3 class="section-title">Look-ahead pre-flight</h3>
            <p class="field-hint">
              Every 30 s the next rows are checked: the file is in the media root, its size and asset id match its
              sidecar. A problem shows on the row as "will fail at HH:MM", with Skip and Hold, before the cut.
            </p>
            <div class="field-row">
              <div class="field">
                <label class="field-label" for="look-ahead-rows">Rows</label>
                <input id="look-ahead-rows" v-model.number="localState.lookAheadRows" class="input" type="number" min="1" max="50" />
              </div>
              <div class="field">
                <label class="field-label" for="look-ahead-minutes">Minutes ahead</label>
                <input id="look-ahead-minutes" v-model.number="localState.lookAheadMinutes" class="input" type="number" min="1" max="720" />
              </div>
            </div>
          </section>

          <section class="settings-section">
            <h3 class="section-title">Connection</h3>
            <div class="field">
              <label class="field-label" for="osc-port">OSC feedback port</label>
              <input
                id="osc-port"
                v-model.number="localState.casparOscPort"
                class="input"
                :class="{ 'input--invalid': oscPortError }"
                type="number"
                min="1"
                max="65535"
                placeholder="6250"
              />
              <p v-if="oscPortError" class="field-error">{{ oscPortError }}</p>
              <p v-else class="field-hint">Must match the UDP port in CasparCG's &lt;predefined-client&gt; (default 6250).</p>
            </div>
            <dl class="env-list">
              <div class="env-row"><dt>AMCP port</dt><dd class="mono">5250 (fixed)</dd></div>
            </dl>
          </section>

          <section class="settings-section">
            <h3 class="section-title">Timing</h3>
            <div class="field">
              <label class="field-label" for="playout-profile">Playout profile</label>
              <select id="playout-profile" v-model="localState.playoutProfile" class="select">
                <option value="PAL_1080I50">PAL 1080i50 (interlaced)</option>
                <option value="PAL_1080P25">PAL 1080p25 (progressive)</option>
              </select>
            </div>
            <div class="field">
              <label class="field-label" for="transition-frames">Transition length — {{ localState.transitionFrames }} frames</label>
              <input id="transition-frames" v-model.number="localState.transitionFrames" class="range" type="range" min="1" max="10" />
            </div>
            <div class="field">
              <label class="field-label" for="preroll-frames">Pre-roll buffer — {{ localState.prerollFrames }} frames</label>
              <input id="preroll-frames" v-model.number="localState.prerollFrames" class="range" type="range" min="1" max="12" />
            </div>
          </section>
        </div>

        <!-- ============================================== Hardware ==== -->
        <div v-if="activeSection === 'hardware'">
          <section class="settings-section">
            <h3 class="section-title">DeckLink</h3>
            <p class="section-hint">The setup wizard writes these. They are shown here so you can check them without opening it.</p>
            <dl class="env-list">
              <div class="env-row">
                <dt>Program out</dt>
                <dd>{{ localState.decklinkOutputDevice > 0 ? `DeckLink ${localState.decklinkOutputDevice}` : 'Not configured' }}</dd>
              </div>
              <div class="env-row">
                <dt>Output name</dt>
                <dd class="mono">{{ localState.decklinkOutputName || '—' }}</dd>
              </div>
              <div class="env-row">
                <dt>Live input</dt>
                <dd>{{ localState.decklinkInputDevice > 0 ? `DeckLink ${localState.decklinkInputDevice} · ${localState.decklinkInputFormat}` : 'Disabled' }}</dd>
              </div>
              <div class="env-row">
                <dt>Live source name</dt>
                <dd class="mono">{{ localState.liveInputSourceName || '—' }}</dd>
              </div>
            </dl>
          </section>

          <section class="settings-section">
            <h3 class="section-title">Media path</h3>
            <div class="field">
              <label class="field-label" for="media-path">Local media folder</label>
              <div class="input-with-button">
                <input id="media-path" v-model="localState.localMediaPath" class="input" type="text" placeholder="D:/Media" />
                <BaseButton variant="secondary" icon="folder-open" label="Browse" @click="pickPath('media')">Browse</BaseButton>
              </div>
              <p class="field-hint">Where CasparCG looks for clips. Editable here as well as in the wizard.</p>
            </div>
          </section>

          <section class="settings-section">
            <h3 class="section-title">Tools</h3>
            <div class="server-actions">
              <BaseButton variant="primary" @pointerenter="preloadDeckLinkWizard()" @click="showDecklinkWizard = true">
                Open setup wizard
              </BaseButton>
              <BaseButton variant="secondary" @pointerenter="preloadCasparConfigModal()" @click="showCasparConfigurator = true">
                Advanced XML configurator
              </BaseButton>
            </div>
          </section>
        </div>

        <!-- ======================================= Media & ingest ==== -->
        <div v-if="activeSection === 'media'">
          <section class="settings-section">
            <h3 class="section-title">PlayoutTranscode API</h3>
            <div class="field">
              <label class="field-label" for="api-url">API base URL</label>
              <div class="input-with-button">
                <input
                  id="api-url"
                  v-model="localState.ingestorApiBaseUrl"
                  class="input"
                  :class="{ 'input--invalid': apiUrlError }"
                  type="text"
                  placeholder="http://127.0.0.1:4353"
                />
                <BaseButton
                  variant="secondary"
                  :loading="connectionProbe.state === 'testing'"
                  @click="testIngestorConnection"
                >Test connection</BaseButton>
              </div>
              <p v-if="apiUrlError" class="field-error">{{ apiUrlError }}</p>
              <p v-else class="field-hint">Asset metadata, mezzanine validation and virtual subclips come from here.</p>
              <p
                v-if="connectionProbe.state !== 'idle' && connectionProbe.state !== 'testing'"
                class="probe-result"
                :class="`probe-${connectionProbe.state}`"
              >
                <AppIcon :name="connectionProbe.state === 'ok' ? 'check' : 'alert'" :size="14" />
                <span>{{ connectionProbe.message }}</span>
              </p>
            </div>

            <SecretField
              v-model="keyDrafts.ingestorApiToken"
              secret="ingestorApiToken"
              label="API token"
              placeholder="Leave empty unless the service sets server.api_token"
              without-it="The transcoder refuses every call without its token, if it has one."
            >
              Needed once the service has a token (<code>PlayoutTranscode gen-token</code>); without it every call but
              the health check is refused. Kept in Windows Credential Manager, never in a file.
            </SecretField>
          </section>

          <section class="settings-section" data-testid="media-root-settings">
            <h3 class="section-title">Media root</h3>
            <p class="section-hint">
              The transcoder, PlayOut and CasparCG must use the same folder. PlayOut proves it by finding the
              transcoder's registry marker (<span class="mono">.playouttranscode-registry.json</span>) in the folder below.
            </p>
            <dl v-if="mediaRootUi.advert.value" class="env-list">
              <div class="env-row">
                <dt>Transcoder publishes to</dt>
                <dd class="mono">
                  {{ mediaRootUi.advert.value.target_folder || '—' }}<template v-if="mediaRootUi.advert.value.host"> on {{ mediaRootUi.advert.value.host }}</template>
                </dd>
              </div>
            </dl>
            <p v-else-if="mediaRootUi.result.value?.transcoder_error" class="field-hint">
              The transcoder did not say where it publishes ({{ mediaRootUi.result.value.transcoder_error }}).
            </p>
            <div v-if="mediaRootUi.proposal.value" class="probe-result probe-ok" data-testid="media-root-proposal">
              <AppIcon name="info" :size="14" />
              <span>The transcoder runs on this PC and publishes to <span class="mono">{{ mediaRootUi.proposal.value }}</span>.</span>
              <BaseButton variant="secondary" size="sm" @click="mediaRootUi.useProposal()">Use this folder</BaseButton>
            </div>
            <div class="field">
              <label class="field-label" for="media-root-path">
                {{ mediaRootUi.isRemote.value ? "How this PC sees the transcoder's folder" : 'Local media path' }}
              </label>
              <div class="input-with-button">
                <input
                  id="media-root-path"
                  v-model="localState.localMediaPath"
                  class="input mono"
                  type="text"
                  :placeholder="mediaRootUi.isRemote.value ? '\\\\TRANSCODER\\Mezz or Z:/' : 'D:/Media'"
                />
                <BaseButton
                  variant="secondary"
                  :loading="mediaRootUi.verifying.value"
                  data-testid="media-root-verify"
                  @click="mediaRootUi.verify()"
                >Verify</BaseButton>
              </div>
              <p v-if="mediaRootUi.verifyError.value" class="field-error">{{ mediaRootUi.verifyError.value }}</p>
              <p
                v-else-if="mediaRootUi.resultIsForDraft.value && !mediaRootUi.view.value.hidden"
                class="probe-result"
                :class="mediaRootUi.view.value.tone === 'ready' ? 'probe-ok' : 'probe-fail'"
                data-testid="media-root-verdict"
              >
                <AppIcon :name="mediaRootUi.view.value.tone === 'ready' ? 'check' : 'alert'" :size="14" />
                <span>{{ mediaRootUi.view.value.detail }}</span>
              </p>
              <p v-else class="field-hint">The same value as Hardware → Media path. Save to apply it.</p>
            </div>
            <dl v-if="mediaRootUi.mediaRoot.status?.caspar_media_path" class="env-list">
              <div class="env-row">
                <dt>CasparCG plays from</dt>
                <dd class="mono">{{ mediaRootUi.mediaRoot.status.caspar_media_path }}</dd>
              </div>
            </dl>
            <div v-if="mediaRootUi.canFix.value" class="server-actions">
              <BaseButton
                variant="primary"
                :disabled="isPlayoutPlaying || mediaRootUi.mediaRoot.fixing"
                :loading="mediaRootUi.mediaRoot.fixing"
                data-testid="media-root-fix-settings"
                @click="mediaRootUi.mediaRoot.fixCasparMediaPath(isPlayoutPlaying)"
              >Fix CasparCG media path</BaseButton>
            </div>
          </section>

          <section class="settings-section">
            <h3 class="section-title">AI designer</h3>
            <p class="section-hint">
              Powers the AI designer in CG Studio: a prompt in, three complete looks out, with the option of new
              artwork for the station ID, the rating badge, the warning glyphs and the tag icons.
            </p>

            <SecretField
              v-model="keyDrafts.aiApiKey"
              secret="aiApiKey"
              label="API key"
              placeholder="sk-ant-…"
              without-it="The AI designer in CG Studio is off without its key."
            >
              Used only by PlayOut's studio bridge, which makes the call. Kept in Windows Credential Manager: never in
              a file, in the advisory template, or in an exported preset. Without it the AI designer is off.
            </SecretField>

            <div class="field-row">
              <div class="field">
                <label class="field-label" for="ai-model">Model</label>
                <select id="ai-model" v-model="localState.aiModel" class="input" data-testid="ai-model">
                  <option value="claude-opus-5">Claude Opus 5</option>
                  <option value="claude-sonnet-5">Claude Sonnet 5</option>
                </select>
                <p class="field-hint">Opus for design work; Sonnet costs less and is quicker.</p>
              </div>

              <div class="field">
                <label class="field-label" for="ai-effort">Effort</label>
                <select id="ai-effort" v-model="localState.aiEffort" class="input" data-testid="ai-effort">
                  <option value="low">Low</option>
                  <option value="medium">Medium</option>
                  <option value="high">High</option>
                  <option value="xhigh">Very high</option>
                  <option value="max">Maximum</option>
                </select>
                <p class="field-hint">
                  How hard it thinks. A full generation with artwork uses one level above this.
                </p>
              </div>

              <div class="field">
                <label class="field-label" for="ai-cap">Monthly cap</label>
                <input
                  id="ai-cap"
                  v-model.number="localState.aiMonthlyCapUsd"
                  class="input"
                  type="number"
                  min="0"
                  step="5"
                  data-testid="ai-monthly-cap"
                />
                <p class="field-hint">
                  US dollars, 0 for none. CG Studio shows the month's total, and stops generating once it
                  reaches the cap.
                </p>
              </div>
            </div>
          </section>

          <section class="settings-section">
            <h3 class="section-title">FFmpeg</h3>
            <div class="field">
              <label class="field-label" for="ffmpeg-path">Binary folder override</label>
              <div class="input-with-button">
                <input id="ffmpeg-path" v-model="localState.ffmpegBinPath" class="input" type="text" placeholder="Requirements/ffmpeg/bin" />
                <BaseButton variant="secondary" icon="folder-open" label="Browse" @click="pickPath('ffmpeg-bin')">Browse</BaseButton>
              </div>
              <p class="field-hint">Leave blank to use Requirements/ffmpeg/bin next to the installation.</p>
            </div>
          </section>

          <section class="settings-section">
            <h3 class="section-title">Recycle Bin</h3>
            <div class="field">
              <label class="field-label" for="purge-schedule">Keep deleted items for</label>
              <select id="purge-schedule" v-model="localState.recycleBinAutoPurge" class="select">
                <option value="disabled">Forever (no automatic purge)</option>
                <option value="1week">1 week</option>
                <option value="2weeks">2 weeks</option>
                <option value="3weeks">3 weeks</option>
                <option value="1month">1 month</option>
              </select>
              <p class="field-hint">Older items are removed from disk and database during background maintenance.</p>
            </div>

            <div class="danger-zone">
              <div>
                <p class="danger-zone-title">Empty the Recycle Bin</p>
                <p class="danger-zone-hint">Deletes every soft-deleted item from storage now. This cannot be undone.</p>
              </div>
              <BaseButton variant="danger" icon="trash" @click="emptyBinFromSettings">Empty now</BaseButton>
            </div>
          </section>
        </div>

        <!-- ========================================= Graphics (CG) ==== -->
        <div v-if="activeSection === 'graphics'">
          <section class="settings-section">
            <h3 class="section-title">CG Studio</h3>
            <p class="section-hint">
              Compliance graphics (layer 32), the station ID bug and the emergency crawl (layer 33) are authored in CG
              Studio. Deploying writes the template and its preset to CasparCG.
            </p>
            <dl class="env-list">
              <div class="env-row"><dt>Badge shape</dt><dd>{{ localState.cgAdvisoryConfig.badgeShape || 'Squircle' }}</dd></div>
              <div class="env-row"><dt>Layer 32 template</dt><dd class="mono">{{ localState.cgExplanationTemplate || 'playout/advisory' }}</dd></div>
              <div class="env-row"><dt>Layer 33 template</dt><dd class="mono">{{ localState.cgCrawlTemplate || 'playout/crawl' }}</dd></div>
            </dl>
            <p v-if="!appProfile.modules.studio" class="field-hint">CG Studio is off. Turn it on in Performance.</p>
            <div class="server-actions">
              <BaseButton v-if="appProfile.modules.studio" variant="primary" @click="launchBrowserStudio">Open CG Studio</BaseButton>
              <BaseButton variant="secondary" :loading="isDeployingTemplates" @click="deployTemplatesFromSettings">
                Deploy templates
              </BaseButton>
              <BaseButton variant="ghost" icon="folder-open" @click="openTemplateDir">Open templates folder</BaseButton>
            </div>
          </section>

          <section class="settings-section">
            <h3 class="section-title">Station logo</h3>
            <label class="check-row">
              <input v-model="localState.cg.stationIdEnabled" type="checkbox" />
              <span>Keep the station ID bug on air</span>
            </label>
            <p class="field-hint">
              When off, the logo layer is cleared on stop. Its artwork and position come from CG Studio.
            </p>
          </section>

          <section class="settings-section">
            <h3 class="section-title">Brand Kit</h3>
            <BrandKitSettings :unsaved="brandUnsaved" />
          </section>

          <section class="settings-section">
            <h3 class="section-title">Template identifiers</h3>
            <div class="field">
              <label class="field-label" for="advisory-template">Advisory template (layer 32)</label>
              <div class="input-with-button">
                <input id="advisory-template" v-model="localState.cgExplanationTemplate" class="input" type="text" placeholder="playout/advisory" />
                <BaseButton variant="secondary" icon="folder-open" label="Browse for advisory template" @click="pickPath('cg-advisory-template')" />
              </div>
              <p class="field-hint">Default <code>playout/advisory</code> — the Greek NCRTV rating banner and content warnings.</p>
            </div>
            <div class="field">
              <label class="field-label" for="crawl-template">Crawl template (layer 33)</label>
              <div class="input-with-button">
                <input id="crawl-template" v-model="localState.cgCrawlTemplate" class="input" type="text" placeholder="playout/crawl" />
                <BaseButton variant="secondary" icon="folder-open" label="Browse for crawl template" @click="pickPath('cg-crawl-template')" />
              </div>
              <p class="field-hint">Default <code>playout/crawl</code> — the 50 fps ticker.</p>
            </div>
          </section>
        </div>

        <!-- ====================================== QC & compliance ==== -->
        <div v-if="activeSection === 'qc'">
          <section class="settings-section">
            <h3 class="section-title">Warning sensitivity</h3>
            <p class="section-hint">How much the library and rundown flag before an item is considered fit to air.</p>
            <RadioCardGroup
              v-model="localState.qcSensitivity"
              label="Warning sensitivity"
              stacked
              :options="[
                { value: 'strict', title: 'Strict', description: 'Flags every advisory, including frame-alignment and loudness notes.' },
                { value: 'production', title: 'Production', badge: 'Recommended', description: 'Flags anything that would affect the take; ignores sub-clip alignment notes.' },
                { value: 'lenient', title: 'Lenient', description: 'Flags only faults that would black the output: missing file, unplayable format, zero duration.' }
              ]"
            />
          </section>
        </div>

        <!-- =========================================== Performance ==== -->
        <div v-if="activeSection === 'performance'">
          <section class="settings-section">
            <h3 class="section-title">Profile</h3>
            <p class="section-hint">How much of this PC Aether may use. What goes on air is the same in all three.</p>
            <RadioCardGroup v-model="performanceDraft.profile" label="Profile" :options="profileOptions" />
          </section>

          <section class="settings-section">
            <h3 class="section-title">Optional parts</h3>
            <label class="check-row">
              <input v-model="performanceDraft.modules.studio" type="checkbox" />
              <span>CG Studio</span>
            </label>
            <p class="field-hint">
              Uses nothing until you open it, and then runs until Aether closes or you turn it off here. Save your work in
              the Studio first. When it is off, graphics that are already deployed still go on air.
            </p>
          </section>
        </div>

        <!-- ============================================== Advanced ==== -->
        <div v-if="activeSection === 'advanced'">
          <section class="settings-section">
            <h3 class="section-title">Debug tools</h3>
            <label class="check-row">
              <input v-model="localState.debugMode" type="checkbox" />
              <span>Enable debug tools and diagnostics</span>
            </label>
            <p class="field-hint">
              Turns on the media library's debug panel with the live Ingestor log, the frame-timing (jank) monitor, and
              detailed console logging. Leave it off during a broadcast: the log panel updates reactively.
            </p>
          </section>

          <section class="settings-section">
            <h3 class="section-title">Layout</h3>
            <div class="server-actions">
              <BaseButton variant="secondary" icon="refresh" @click="resetPanelLayout">Reset panel sizes</BaseButton>
            </div>
            <p class="field-hint">Puts the library back to its default width, unfolds it, and resets the folder tree split.</p>
          </section>
        </div>
      </div>
    </div>

    <template #footer>
      <ModalFooterActions>
        <template #destructive>
          <span v-if="validationErrors.length" class="footer-validation">
            <AppIcon name="alert" :size="14" />
            <span>{{ validationErrors.length }} field needs attention</span>
          </span>
        </template>
        <template #secondary>
          <BaseButton variant="secondary" @click="discardAndClose">Cancel</BaseButton>
        </template>
        <template #primary>
          <BaseButton variant="primary" :disabled="!canSave" :loading="isSaving" @click="saveSettings">
            Save
          </BaseButton>
        </template>
      </ModalFooterActions>
    </template>
  </BaseModal>

  <!-- Sub-modals -->
  <CasparConfigModal
    v-if="showCasparConfigurator"
    :is-open="showCasparConfigurator"
    :initial-path="effectiveCasparConfigPath"
    @update:path="onCasparConfigPathUpdate"
    @close="showCasparConfigurator = false"
  />

  <DeckLinkWizard
    v-if="showDecklinkWizard"
    :is-open="showDecklinkWizard"
    :initial-path="effectiveCasparConfigPath"
    @close="onDecklinkWizardClose"
  />
</template>

<style scoped>
/* The shell (backdrop, header, body scroll, footer) is BaseModal's; buttons,
   inputs and selects are components.css's. What is left is the rail, the
   section rhythm, and the few status badges this dialog owns. */

.settings-layout {
    display: grid;
    grid-template-columns: 180px 1fr;
    gap: var(--space-4);
    /* One fixed height for every section. Sized to its content, the dialog
       grew and shrank as the operator moved down the rail, and the rail moved
       with it. A short section now leaves blank space below it; a long one
       scrolls inside the pane. */
    height: min(600px, calc(100vh - 260px));
}

/* --- Left rail (§4.1) --------------------------------------------------- */

.settings-rail {
    display: flex;
    flex-direction: column;
    gap: var(--space-0);
    padding-right: var(--space-3);
    border-right: 1px solid var(--border-subtle);
    overflow-y: auto;
}

.rail-filter {
    position: relative;
    display: flex;
    align-items: center;
    margin-bottom: var(--space-2);
}

.rail-filter-icon {
    position: absolute;
    left: var(--space-2);
    color: var(--text-muted);
    pointer-events: none;
}

.rail-filter-input {
    height: var(--control-h-sm);
    /* §3.8: the field clears a 16px toolbar icon, not a 14px row one. */
  padding-left: calc(var(--space-2) * 2 + 16px);
    font-size: var(--fs-xs);
}

.settings-tab-btn {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    width: 100%;
    padding: var(--space-2) var(--space-2);
    border: 1px solid transparent;
    border-radius: var(--radius-md);
    background: transparent;
    color: var(--text-secondary);
    font-family: var(--font-ui);
    font-size: var(--fs-sm);
    font-weight: var(--fw-semibold);
    text-align: left;
    cursor: pointer;
    transition:
        background-color var(--dur-fast) var(--ease-out),
        color var(--dur-fast) var(--ease-out);
}

.settings-tab-btn:hover {
    background: var(--bg-hover);
    color: var(--text-primary);
}

.settings-tab-btn:focus-visible {
    outline: none;
    box-shadow: var(--focus-ring);
}

.settings-tab-btn.active {
    background: var(--bg-active);
    color: var(--text-primary);
    border-color: color-mix(in srgb, var(--accent-primary) 35%, transparent);
}

.rail-item-text {
    display: flex;
    flex-direction: column;
    gap: var(--space-0);
    min-width: 0;
}

.rail-item-label,
.rail-item-sub {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.rail-item-sub {
    font-size: var(--fs-xs);
    font-weight: var(--fw-regular);
    color: var(--text-muted);
}

/* A search jump lands on a section: its title takes the accent for a moment,
   so the eye finds the setting in a pane that may hold five. */
.settings-section .section-title {
    transition: color var(--dur-slow) var(--ease-out);
}

.settings-section.is-search-hit .section-title {
    color: var(--accent-primary);
}

.rail-empty {
    margin: var(--space-2) 0 0;
    font-size: var(--fs-xs);
    color: var(--text-muted);
}

/* --- Content pane ------------------------------------------------------- */

.settings-pane {
    min-width: 0;
    overflow-y: auto;
    padding-right: var(--space-2);
}

.settings-section {
    padding-bottom: var(--space-5);
    margin-bottom: var(--space-5);
    border-bottom: 1px solid var(--border-subtle);
}

.settings-section:last-child {
    margin-bottom: 0;
    border-bottom: none;
}

.section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    flex-wrap: wrap;
}

.section-head-status {
    display: flex;
    align-items: center;
    gap: var(--space-2);
}

.section-title {
    margin: 0 0 var(--space-1);
    font-size: var(--fs-md);
    font-weight: var(--fw-bold);
    color: var(--text-primary);
}

.section-hint {
    margin: 0 0 var(--space-3);
    font-size: var(--fs-xs);
    line-height: var(--lh-body);
    color: var(--text-secondary);
}

/* It is longer in Greek: the switches below stay where they are when the language changes. */
.language-hint {
    min-height: 2lh;
}

/* --- Fields ------------------------------------------------------------- */

.settings-pane .field {
    margin-bottom: var(--space-3);
}

.settings-pane .field:last-child {
    margin-bottom: 0;
}

/* Three short fields that belong together read better side by side than as
   three full-width rows with three hints between them. */
.field-row {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
    gap: var(--space-3);
}

.settings-pane .field-row .field {
    margin-bottom: var(--space-3);
}

.field-hint.is-ok {
    color: var(--status-ready);
}

.field-hint.is-bad {
    color: var(--status-error);
}

.input-with-button {
    display: flex;
    align-items: center;
    gap: var(--space-2);
}

.input-with-button .input {
    flex: 1 1 auto;
    min-width: 0;
}

.check-row {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-1) 0;
    font-size: var(--fs-sm);
    color: var(--text-primary);
    cursor: pointer;
}

.range {
    width: 100%;
    accent-color: var(--accent-primary);
}

.server-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    margin-top: var(--space-3);
}

/* --- Read-only definition lists (replacing the summary "cards") --------- */

.env-list {
    margin: var(--space-2) 0 0;
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--border-subtle);
    border-radius: var(--radius-md);
    background: var(--bg-input);
}

.env-row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-0) 0;
}

.env-row dt {
    flex-shrink: 0;
    font-size: var(--fs-xs);
    color: var(--text-secondary);
}

.env-row dd {
    margin: 0;
    min-width: 0;
    font-size: var(--fs-xs);
    color: var(--text-primary);
    text-align: right;
    overflow-wrap: anywhere;
}

.mono {
    font-family: var(--font-mono);
}

/* --- Status badges ------------------------------------------------------ */

.instance-role-badge,
.process-state-badge {
    padding: var(--space-0) var(--space-2);
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    font-size: var(--fs-xs);
    font-weight: var(--fw-bold);
    letter-spacing: var(--tracking-caps);
    text-transform: capitalize;
    white-space: nowrap;
}

.role-primary,
.state-operational {
    background: color-mix(in srgb, var(--status-ready) 15%, transparent);
    border-color: color-mix(in srgb, var(--status-ready) 40%, transparent);
    color: var(--status-ready);
}

.role-monitor,
.state-external_running {
    background: color-mix(in srgb, var(--accent-purple) 15%, transparent);
    border-color: color-mix(in srgb, var(--accent-purple) 40%, transparent);
    color: var(--accent-purple);
}

.state-starting {
    background: color-mix(in srgb, var(--status-processing) 15%, transparent);
    border-color: color-mix(in srgb, var(--status-processing) 40%, transparent);
    color: var(--status-processing);
}

.state-stopped {
    background: color-mix(in srgb, var(--status-warning) 15%, transparent);
    border-color: color-mix(in srgb, var(--status-warning) 40%, transparent);
    color: var(--status-warning);
}

.state-crashed {
    background: color-mix(in srgb, var(--status-error) 15%, transparent);
    border-color: color-mix(in srgb, var(--status-error) 40%, transparent);
    color: var(--status-error);
}

.state-unconfigured {
    background: color-mix(in srgb, var(--status-offline) 15%, transparent);
    border-color: color-mix(in srgb, var(--status-offline) 40%, transparent);
    color: var(--text-secondary);
}

/* --- Theme swatch (§4.2: a real preview, not a text badge) --------------

   A swatch has to paint its own theme's palette while a *different* theme is
   active, so its three colours cannot be tokens. §5.2 moved them out of this
   stylesheet into `config/themes.ts` and binds them through `:style`: they are
   data about a theme, not a style of this component, and this file is now at
   zero colour literals. */

.theme-swatch {
    display: inline-flex;
    align-items: center;
    gap: var(--space-0);
    padding: var(--space-0);
    border: 1px solid var(--border-medium);
    border-radius: var(--radius-sm);
}

.swatch-chip {
    display: block;
    width: 10px;
    height: 14px;
    border-radius: var(--radius-sm);
}

.swatch-accent {
    width: 6px;
}

/* --- Connection probe & danger zone ------------------------------------- */

.probe-result {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    margin: var(--space-2) 0 0;
    font-size: var(--fs-xs);
}

.probe-ok {
    color: var(--status-ready);
}

.probe-warn {
    color: var(--status-warning);
}

.probe-fail {
    color: var(--status-error);
}

.danger-zone {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    margin-top: var(--space-3);
    padding: var(--space-3);
    border: 1px solid color-mix(in srgb, var(--status-error) 25%, transparent);
    border-radius: var(--radius-md);
    background: color-mix(in srgb, var(--status-error) 8%, transparent);
}

.danger-zone-title {
    margin: 0;
    font-size: var(--fs-sm);
    font-weight: var(--fw-semibold);
    color: var(--text-primary);
}

.danger-zone-hint {
    margin: var(--space-0) 0 0;
    font-size: var(--fs-xs);
    color: var(--text-secondary);
}

.footer-validation {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    font-size: var(--fs-xs);
    color: var(--status-error);
}

code {
    font-family: var(--font-mono);
    font-size: 0.95em;
    padding: 0 var(--space-0);
    border-radius: var(--radius-sm);
    background: var(--bg-hover);
}

@media (max-width: 720px) {
    .settings-layout {
        grid-template-columns: 1fr;
    }

    .settings-rail {
        border-right: none;
        border-bottom: 1px solid var(--border-subtle);
        padding-right: 0;
        padding-bottom: var(--space-2);
    }
}
</style>
