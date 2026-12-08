/**
 * ביגוד (Bigud) data reload registration.
 * Wires the bigud reloader into DataReloadService (admin dashboard).
 *
 * Disabled until switched on in the Data Loader CONFIGURATION TAB (a row in
 * provider_config, read live on every call by guardReloadFn). The import
 * window (bigud_import_months) is set there too: Reut asked for the last two
 * years only, i.e. 24.
 */

const { loadBigud, indexBigud, getBigudDataInfo, FILE_TO_TABLE } = require('../../scripts/reload-bigud');
const { getPool } = require('../../services/db.bigud');
const { guardReloadFn } = require('../../services/reload-guard');

function register(dataReloadService) {
  dataReloadService.registerReloader('bigud', {
    loadFn:          guardReloadFn('bigud', 'Bigud', loadBigud),
    indexFn:         guardReloadFn('bigud', 'Bigud', indexBigud),
    gcsFolderPrefix: 'bigud/',
    // Which delivered files this dataset actually loads — the folder also
    // holds ~25 Qlik helper files and the club files, which are not loaded.
    fileMap:         FILE_TO_TABLE,
    dataInfoFn:      getBigudDataInfo,
    pool:            getPool(),
  });
}

module.exports = { register };
