/**
 * Small deliberate faults. Each one is put into the template (or the data) and
 * the tests must notice it: that is the proof that they would notice a real one.
 */
export const templateFaults = [
  ['the badge appears 0.05 s late', 'duration: 0.55,\n          ease: \'power3.out\'', 'duration: 0.60,\n          ease: \'power3.out\''],
  ['the explanation stays 0.1 s longer', 'masterTL.to({}, { duration: holdRating });', 'masterTL.to({}, { duration: holdRating + 0.1 });'],
  ['the warning leaves 0.1 s early', 'masterTL.to({}, { duration: holdWarning });', 'masterTL.to({}, { duration: holdWarning - 0.1 });'],
  ['the explanation enters with another curve', "ease: 'back.out(1.4)'", "ease: 'back.out(1.5)'"],
  ['the warning icon enters with another curve', "ease: 'back.out(1.5)'", "ease: 'back.out(1.6)'"],
  ['the text box is 1 px taller', 'height: 44,', 'height: 45,'],
  ['the text box is 1 px wider', 'width: primaryWidth,', 'width: primaryWidth + 1,'],
  ['the badge is at 99 %', "gsap.set(badgeContainer, { scale: 1, opacity: 1 });", "gsap.set(badgeContainer, { scale: 1, opacity: 0.99 });"],
  ['the logo is slightly smaller', 'gsap.set(stLogoStage, { scale: 1, opacity: 1 });', 'gsap.set(stLogoStage, { scale: 0.995, opacity: 1 });'],
  ['ΤΠ is missing', "tpBadge.classList.add('visible');", ''],
  ['the tag slides in from elsewhere', 'x: isFlipped ? 26 : -26,', 'x: isFlipped ? 24 : -24,'],
  ['the tag leaves faster', 'duration: 0.28,', 'duration: 0.24,'],
  ['the LIVE dot beats faster', 'livePulse 1.8s', 'livePulse 1.7s'],
  ['the LIVE dot is another red', '#ef4444', '#ef4544'],
  ['LIVE has lost its dot', "iconHtml = '<span class=\"station-live-dot\"></span>';", "iconHtml = '';"],
  // Seen only when a row is cut before its end.
  ['the text box is not reset', "gsap.set(textSlotMask, { width: 0, height: 44, opacity: 1 });\n      gsap.set(accentLine, { scaleX: 0 });", ''],
  ['a box cuts the glow of the logo', '</head>', '<style>#station-logo-container{overflow:hidden!important}</style></head>'],
  // Seen only after CG ADD, which is update() and then play().
  ['play() hides the logo', "endDeferredRender();\n      }\n      if (window.__cgDebug) window.__cgDebug.updates++;\n      window.play();",
    "endDeferredRender();\n      }\n      if (masterTL) masterTL.play(0);",
    "window.play = function() {", "window.play = function() {\n      gsap.set('#station-logo-stage', { opacity: 0 });"],
  ['the badge disappears with the explanation', "scaleX: 0,\n            duration: 0.3,", "scaleX: 0,\n            onComplete: () => gsap.set(stAdvStage, { opacity: 0 }),\n            duration: 0.3,"],
]

/** Faults in the data PlayOut sends: what the payload becomes. The look's own times win over hold_time. */
export const dataFaults = [
  ['the explanation holds 29 s', (p) => ({ ...p, hold_time: 29, styling: { ...p.styling, ratingHoldSec: 29 } })],
  ['the warning holds 31 s', (p) => ({ ...p, warning_hold_time: 31, styling: { ...p.styling, warningHoldSec: 31 } })],
  ['one warning is lost', (p) => ({ ...p, warnings: p.warnings.slice(1) })],
  ['the warnings change order', (p) => ({ ...p, warnings: [...p.warnings].reverse() })],
  ['one rating for another', (p) => ({ ...p, rating: '12' })],
  ['the wrong tag', (p) => ({ ...p, is_live: false, show_tag: 'movie' })],
  ['ΤΠ is lost', (p) => ({ ...p, tp: false })],
  ['the look is lost', (p) => ({ ...p, styling: undefined })],
  ['the accent colour is off by one', (p) => ({ ...p, styling: { ...p.styling, accentColor: '#692c6e', accentMid: '#692c6e' } })],
]
