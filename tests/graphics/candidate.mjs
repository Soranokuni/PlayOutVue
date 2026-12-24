/**
 * The template under test: what goes on air today. When the graphics move to
 * more than one CasparCG layer, list the layers here from bottom to top, each
 * with the data it gets. The tests then compare the stack with the reference.
 */
export const layers = [{ url: 'advisory.html?onair=1', data: (payload) => payload }]
