// Inputs are normalized game labels (settings.normGameName). Most configured
// games are franchise keywords. Escape from Tarkov is a standalone title, so
// matching its name inside "Escape from Tarkov: Arena" would transfer Arena
// to the wrong farm and count its campaigns and sales toward the wrong target.
const TARKOV = "escape from tarkov";

function matchesGameKeyword(label, keyword) {
  return !!label && !!keyword && (keyword === TARKOV ? label === keyword : label.includes(keyword));
}

// Some sources use a shorter game label in either direction. A reverse
// substring check must not undo the exact match when one label is Tarkov.
function sameGameKey(a, b) {
  if (!a || !b) return false;
  if (a === TARKOV || b === TARKOV) return a === b;
  return a.includes(b) || b.includes(a);
}

module.exports = { TARKOV, matchesGameKeyword, sameGameKey };
