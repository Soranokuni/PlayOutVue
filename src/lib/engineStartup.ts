/**
 * Whether PlayOut starts CasparCG itself when the app opens.
 *
 * Only when nothing is running and the operator asked for it in Settings. It
 * used to start a stopped engine whatever the setting said, which on a PC with
 * a second engine or a service of its own takes the output away from them.
 */
export const startsEngineAtLaunch = (isRunning: boolean, autoStart: boolean): boolean =>
  !isRunning && autoStart;
