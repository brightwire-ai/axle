// PreConfig.js — locks static draw.io into offline, stealth, embed-only mode.
// Zero cloud storage, zero telemetry, zero external icon/font/export calls.
window.DRAWIO_BASE_URL = window.location.origin;
window.EXPORT_URL = null;
window.PLANT_URL = null;
window.DRAW_MATH_URL = null;
window.VSD_CONVERT_URL = null;
window.EMF_CONVERT_URL = null;
window.ICONSEARCH_URL = null;
window.OPEN_URL = null;
window.SAVE_URL = null;
window.PROXY_URL = null;
window.SHAPES_URL = window.location.origin + '/shapes';
window.STENCIL_PATH = window.location.origin + '/stencils';
window.IMAGE_PATH = window.location.origin + '/images';
window.STYLE_PATH = window.location.origin + '/styles';
window.RESOURCES_PATH = window.location.origin + '/resources';
window.DRAWIO_CONFIG = {
  compressXml: false,
  defaultLibraries: 'general;basic;arrows2;flowchart',
  enabledLibraries: ['general', 'basic', 'arrows2', 'flowchart', 'bpmn', 'uml', 'er', 'network'],
  enableCustomLibraries: false,
  enableStoreBkp: false,
  lockdown: true,
};
