/** base を、コンテナ名に使える形にし、使われていない名前にして返す。 */
export function pickName(base, usedNames) {
  const used = new Set(usedNames);
  const clean = base.toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^[^a-z0-9]+|-+$/g, '') || 'app';
  let name = clean;
  for (let i = 2; used.has(name); i++) name = `${clean}-${i}`;
  return name;
}
