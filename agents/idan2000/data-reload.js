/**
 * עידן 2000 (Idan 2000) data reload registration.
 * Wires the idan2000 reloader into DataReloadService (admin dashboard).
 *
 * Disabled until switched on in the Data Loader CONFIGURATION TAB (a row in
 * provider_config, read live on every call by guardReloadFn). The import
 * window (idan2000_import_months) is set there too: 0 = load all history
 * (see scripts/reload-idan2000.js for why the window is not used here).
 */

const { loadIdan2000, indexIdan2000, getIdan2000DataInfo, FILE_TO_TABLE } = require('../../scripts/reload-idan2000');
const { getPool } = require('../../services/db.idan2000');
const { guardReloadFn } = require('../../services/reload-guard');

function register(dataReloadService) {
  dataReloadService.registerReloader('idan2000', {
    loadFn:          guardReloadFn('idan2000', 'Idan 2000', loadIdan2000),
    indexFn:         guardReloadFn('idan2000', 'Idan 2000', indexIdan2000),
    gcsFolderPrefix: 'idan2000/',
    // Which delivered files this dataset actually loads — the folder also
    // holds Qlik metadata files and a comparison calendar, which are not loaded.
    fileMap:         FILE_TO_TABLE,
    dataInfoFn:      getIdan2000DataInfo,
    pool:            getPool(),
  });
}

module.exports = { register };
