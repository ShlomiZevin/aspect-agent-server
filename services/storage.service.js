/**
 * Google Cloud Storage Service
 *
 * Stores original KB files for sync capability between providers.
 * When a file is uploaded to OpenAI or Google KB, we also save the
 * original to GCS so it can be re-uploaded to the other provider later.
 *
 * Environment variables: GCS_BUCKET_NAME; STORAGE_AUTH (see storageAuth.js)
 */
const { Storage } = require('@google-cloud/storage');
const storageAuth = require('./storageAuth');

let storageClient = null;

function getStorageClient() {
  if (!storageClient) {
    // Use service account key file if available, otherwise fall back to ADC
    const keyFilePath = storageAuth.keyFile();

    if (keyFilePath) {
      storageClient = new Storage({ keyFilename: keyFilePath });
      console.log(`🔑 [Storage] Using service account key: ${require('path').basename(keyFilePath)}`);
    } else {
      storageClient = new Storage();
      console.log(`🔑 [Storage] Using Application Default Credentials`);
    }
  }
  return storageClient;
}

class StorageService {
  constructor() {
    // In adc mode there is no default: unset = every call fails (storageAuth.js).
    this.bucketName = process.env.GCS_BUCKET_NAME || (storageAuth.adcOnly() ? null : 'aspect-kb-files');
  }

  getBucket() {
    if (!this.bucketName) storageAuth.bucketName('GCS_BUCKET_NAME');
    return getStorageClient().bucket(this.bucketName);
  }

  /**
   * Upload a file buffer to GCS.
   * @param {Buffer} buffer - File content
   * @param {string} fileName - Original file name
   * @param {string} mimeType - MIME type
   * @param {number} kbId - Knowledge base ID (for path organization)
   * @returns {Promise<string>} - GCS path (e.g. "kb-files/42/1234567890-report.pdf")
   */
  async uploadFile(buffer, fileName, mimeType, kbId, prefix = 'kb-files') {
    const timestamp = Date.now();
    const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
    // `prefix` keeps other file kinds (e.g. spec-files/, task #870) out of
    // the KB folder; every existing caller gets kb-files/ as before.
    const path = `${prefix}/${kbId}/${timestamp}-${safeName}`;

    const file = this.getBucket().file(path);
    await file.save(buffer, {
      metadata: { contentType: mimeType || 'application/octet-stream' },
    });

    console.log(`✅ File saved to GCS: ${path}`);
    return path;
  }

  /**
   * Download a file from GCS.
   * @param {string} gcsPath - GCS path returned by uploadFile
   * @returns {Promise<Buffer>} - File content
   */
  async downloadFile(gcsPath) {
    const file = this.getBucket().file(gcsPath);
    const [buffer] = await file.download();
    return buffer;
  }

  /**
   * Delete a file from GCS.
   * @param {string} gcsPath - GCS path
   */
  async deleteFile(gcsPath) {
    try {
      const file = this.getBucket().file(gcsPath);
      await file.delete();
      console.log(`✅ File deleted from GCS: ${gcsPath}`);
    } catch (err) {
      // Ignore not-found errors
      if (!err.message?.includes('No such object')) {
        console.warn(`⚠️ Could not delete GCS file ${gcsPath}: ${err.message}`);
      }
    }
  }

  /**
   * Check if GCS is configured and reachable.
   * @returns {Promise<boolean>}
   */
  async isAvailable() {
    if (!process.env.GCS_BUCKET_NAME) {
      return false;
    }
    try {
      const [exists] = await this.getBucket().exists();
      return exists;
    } catch {
      return false;
    }
  }
}

module.exports = new StorageService();
