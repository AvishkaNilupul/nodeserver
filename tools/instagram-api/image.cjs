function validateImage(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length > 11 * 1024 * 1024)
    throw Error('Supply a JPEG or PNG as imageBase64, maximum 8 MB decoded');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > 8 * 1024 * 1024 || bytes.toString('base64') !== value ||
      !(bytes.subarray(0, 3).equals(Buffer.from([255,216,255])) || bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))))
    throw Error('Image must be JPEG or PNG, maximum 8 MB');
  return value;
}
async function normalizeImage(base64, square = false) {
  const sharp = require('sharp');
  return sharp(Buffer.from(base64, 'base64'), {limitInputPixels: 40000000}).rotate()
    .resize(square ? 512 : 1080, square ? 512 : 1080, {fit: square ? 'cover' : 'inside', withoutEnlargement: !square})
    .jpeg().toBuffer();
}
async function thumbnail(bytes) {
  return require('sharp')(bytes, {limitInputPixels: 40000000}).rotate().resize(32,32,{fit:'cover'}).removeAlpha().toColourspace('srgb').raw().toBuffer();
}
async function imageDifference(a,b) {
  const [first,second] = await Promise.all([thumbnail(a),thumbnail(b)]);
  return first.reduce((sum,value,i)=>sum+Math.abs(value-second[i]),0)/first.length;
}
module.exports={validateImage,normalizeImage,imageDifference};
