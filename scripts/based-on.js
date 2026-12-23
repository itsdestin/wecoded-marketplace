// What a listing says it was made from ("Originally forked from: X" and "See variants" in the app).
//
// It is the author's own claim, so only the id (and a short version) pass through - never a name: the app
// takes the name from the listing the id points at, so a copy cannot call its parent something it is not.
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function readBasedOn(value, selfId) {
  const id = value && typeof value.id === "string" ? value.id : "";
  if (!ID.test(id) || id === selfId) return undefined;
  const version = typeof value.version === "string" && value.version.length <= 32 ? value.version : undefined;
  return version ? { id, version } : { id };
}

module.exports = { readBasedOn };
