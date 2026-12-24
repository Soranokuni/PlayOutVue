/**
 * The template under test: what goes on air today. When the graphics move to
 * more than one CasparCG layer, list the layers here from bottom to top, each
 * with the data it gets, or null when a row sends it nothing. The tests then
 * compare the stack with the reference. "Reads a stack of layers" in the tests
 * does this with today's template cut in two.
 */
export const layers = [{ url: 'advisory.html?onair=1', data: (payload) => payload }]
