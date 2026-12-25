import { splitGraphicsData } from '../../src/lib/advisoryPayload'

/**
 * The template under test: what goes on air today. The layers of CasparCG from
 * bottom to top, each with the data it gets, or null when a row sends it
 * nothing. The tests compare the stack with the reference.
 */
const split = [
  { url: 'logo.html?onair=1', data: (payload) => splitGraphicsData(payload).logo },
  { url: 'advisory.html?onair=1', data: (payload) => splitGraphicsData(payload).badge },
]

/** One page draws everything: with older files in the engine, or Aether 3.x with these files. */
export const combined = [{ url: 'advisory.html?onair=1', data: (payload) => payload }]

/** GRAPHICS_COMBINED=1 runs the whole suite with the one page. */
export const layers = process.env.GRAPHICS_COMBINED ? combined : split
