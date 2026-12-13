const crypto = require('crypto');
const fs = require('fs').promises;
const path = require('path');
const multer = require('multer');
const { AppError } = require('../utils/errors');

const root = path.resolve(__dirname, '..', '..');
// Where uploaded files live. Locally: public/uploads (served at /uploads) and storage/ (private).
// On a host whose app folder is replaced on every deploy (Render), UPLOADS_ROOT points both at the
// persistent disk: <UPLOADS_ROOT>/public (served at /uploads by app.js) and <UPLOADS_ROOT>/private.
const uploadsRoot = process.env.UPLOADS_ROOT ? path.resolve(process.env.UPLOADS_ROOT) : null;
const publicUploadsDir = uploadsRoot ? path.join(uploadsRoot, 'public') : path.join(root, 'public', 'uploads');
const privateUploadsDir = uploadsRoot ? path.join(uploadsRoot, 'private') : path.join(root, 'storage');
const stores = {
  serviceLogo: { directory: path.join(publicUploadsDir, 'service-logos'), publicPath: '/uploads/service-logos' },
  categoryIcon: { directory: path.join(publicUploadsDir, 'category-icons'), publicPath: '/uploads/category-icons' },
  evidence: { directory: path.join(privateUploadsDir, 'listing-evidence'), publicPath: null },
};

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter(req, file, done) {
    if (!['image/jpeg', 'image/png', 'application/pdf'].includes(file.mimetype)) {
      return done(new AppError(415, 'Upload a JPEG, PNG, or PDF file'));
    }
    done(null, true);
  },
});

function singleUpload(fieldName) {
  const parse = upload.single(fieldName);
  return (req, res, next) => parse(req, res, (error) => {
    if (!error) return next();
    if (error.code === 'LIMIT_FILE_SIZE') return next(new AppError(413, 'File must be 5 MB or smaller'));
    if (error.code === 'LIMIT_UNEXPECTED_FILE') return next(new AppError(400, 'Upload one file using the file field'));
    next(error);
  });
}

function detectFile(buffer) {
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) {
    return { type: 'image/jpeg', ext: 'jpg' };
  }
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { type: 'image/png', ext: 'png' };
  }
  if (buffer.subarray(0, 5).toString('ascii') === '%PDF-') {
    return { type: 'application/pdf', ext: 'pdf' };
  }
  return null;
}

async function storeUploadedFile(file, kind) {
  const store = stores[kind];
  if (!store || !file || !Buffer.isBuffer(file.buffer)) throw new AppError(400, 'A valid upload is required');
  const detected = detectFile(file.buffer);
  if (!detected || detected.type !== file.mimetype || (kind !== 'evidence' && detected.type === 'application/pdf')) {
    throw new AppError(415, 'The uploaded file type is not supported');
  }
  const storageKey = `${crypto.randomUUID()}.${detected.ext}`;
  await fs.mkdir(store.directory, { recursive: true });
  await fs.writeFile(path.join(store.directory, storageKey), file.buffer, { flag: 'wx', mode: 0o600 });
  return {
    storageKey,
    contentType: detected.type,
    fileSize: file.size,
    publicPath: store.publicPath ? `${store.publicPath}/${storageKey}` : null,
    absolutePath: path.join(store.directory, storageKey),
  };
}

function getPrivateEvidencePath(storageKey) {
  if (!/^[0-9a-f-]{36}\.(jpg|png|pdf)$/.test(String(storageKey))) throw new AppError(404, 'Evidence file not found');
  return path.join(stores.evidence.directory, storageKey);
}

async function removeUploadedFile(kind, storageKey) {
  const store = stores[kind];
  if (!store || !/^[0-9a-f-]{36}\.(jpg|png|pdf)$/.test(String(storageKey))) return;
  await fs.unlink(path.join(store.directory, storageKey)).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

module.exports = {
  uploadsRoot, publicUploadsDir, upload, singleUpload, storeUploadedFile, getPrivateEvidencePath, removeUploadedFile };
