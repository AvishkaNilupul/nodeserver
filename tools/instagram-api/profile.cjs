function validateProfilePatch(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== 1 || !Object.hasOwn(value, 'bio')) throw Error('Supply only the bio field');
  if (typeof value.bio !== 'string' || value.bio.length > 150 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value.bio))
    throw Error('Bio must be a string of at most 150 characters');
  return {bio: value.bio.replace(/\r\n?/g, '\n')};
}
async function bioField(page) {
  const field = page.locator('textarea:visible');
  await field.first().waitFor({state: 'visible', timeout: 30000});
  if (await field.count() !== 1) throw Error('Expected one unambiguous bio editor');
  return field;
}
module.exports = {validateProfilePatch, bioField};
