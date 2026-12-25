/**
 * Whether PlayOut starts CasparCG itself when the app opens.
 *
 * Only when nothing is running and the operator asked for it in Settings. It
 * used to start a stopped engine whatever the setting said, which on a PC with
 * a second engine or a service of its own takes the output away from them.
 */
export const startsEngineAtLaunch = (isRunning: boolean, autoStart: boolean): boolean =>
  !isRunning && autoStart;

/**
 * 3.x started a stopped engine whatever the setting said. A station that comes
 * from there keeps that: the setting turns on once, and from then on it is the
 * operator's. `casparAutoStartIsTheOperators` is missing from what 3.x stored,
 * and 3.x carries it along unread, so going back and forth decides nothing again.
 * True when it decided, and the settings have to be saved.
 */
export function keepStartingAfterUpgrade(
  state: { casparAutoStart?: boolean; casparAutoStartIsTheOperators?: boolean },
  usedBefore: boolean,
): boolean {
  if (state.casparAutoStartIsTheOperators) return false;
  if (usedBefore) state.casparAutoStart = true;
  state.casparAutoStartIsTheOperators = true;
  return true;
}
