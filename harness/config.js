// CheerpX endpoints. The public loader hardcodes its engine origin, so if that
// host is unreachable you must point CX_ORIGIN at a reverse proxy you control
// (see proxy/cloudflare-worker.js) and keep the same path layout.
export const CX_ORIGIN = 'https://cxrtnc.leaningtech.com';
export const CX_VERSION = '1.5.1';
export const CX_URL = CX_ORIGIN + '/' + CX_VERSION + '/cx.esm.js';
export const IMAGE_URL = 'wss://disks.webvm.io/debian_buster_large_permis_fixed_01-06-2026.ext2';
