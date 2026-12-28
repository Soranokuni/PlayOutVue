import { approveRequest, bringRequestBack, putRequestAside, type AirRequest } from '../services/mcpRequests';
import { nameOnScreen, type AirGraphic } from '../lib/graphicsAir';
import { rawErrorText } from '../lib/describeError';
import { t } from '../i18n';
import { sayAboutGraphic, sayLowered, sayNotTaken, sayTaken } from './graphicsAirActions';

/** The answers of the operator to a program, each with a toast like those of the bar. They never reject. */
export async function answerWithAir(request: AirRequest, onAir: AirGraphic[]): Promise<void> {
  const { subject } = request;
  try {
    const { taken, lowered } = await approveRequest(request);
    if (taken) sayTaken(taken, onAir);
    else if (lowered) sayLowered(lowered, onAir);
  } catch (error) {
    if (request.wish === 'down') sayAboutGraphic(t('air.notLowered', { name: nameOnScreen(subject, onAir) }), 'error', { detail: rawErrorText(error) });
    else sayNotTaken(subject, error, onAir);
  }
}

export async function answerWithSave(request: AirRequest): Promise<void> {
  const { name, folder } = request.subject;
  try {
    await putRequestAside(request, true);
    sayAboutGraphic(t('ask.saved', { name }), 'success', { detail: folder ? t('ask.savedIn', { folder }) : undefined });
  } catch (error) {
    sayAboutGraphic(t('ask.notAnswered'), 'error', { detail: rawErrorText(error) });
  }
}

async function undoNo(request: AirRequest): Promise<void> {
  try {
    if (!(await bringRequestBack(request))) sayAboutGraphic(t('ask.backLate', { name: request.subject.name }), 'info', { detail: t('ask.backLateDetail') });
  } catch (error) {
    sayAboutGraphic(t('air.undoFailed'), 'info', { detail: rawErrorText(error) });
  }
}

export async function answerWithNo(request: AirRequest): Promise<void> {
  const { name } = request.subject;
  try {
    const { isDeleted } = await putRequestAside(request, false);
    sayAboutGraphic(t('ask.refused', { name }), 'info', {
      detail: isDeleted ? t('ask.refusedGone') : t('ask.refusedDetail'),
      timeoutMs: 9000,
      action: {
        label: t('common.undo'),
        run: () => void undoNo(request),
      },
    });
  } catch (error) {
    sayAboutGraphic(t('ask.notAnswered'), 'error', { detail: rawErrorText(error) });
  }
}
