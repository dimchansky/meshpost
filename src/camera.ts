// Public camera entry point (`@dimchansky/meshpost/camera`, docs/adr/0002): the headless camera
// controller, peer views, and camera device helpers. The implementation lives in internal modules
// (camera-controller, video-capture, video-views, media-inputs).
export {
  attachVideo,
  createCamera,
  listVideoInputs,
  observeVideoView,
  onVideoInputsChange
} from './camera-controller.js'
export type {
  AttachVideoOptions,
  Camera,
  CameraError,
  CameraErrorCode,
  CameraFacing,
  CameraOptions,
  CameraQuality,
  CameraSettings,
  CameraSnapshot,
  CameraStatus,
  CameraStopReason,
  PeerView,
  RemoteCamera,
  VideoInputDevice,
  VideoInputsChangeOptions,
  ViewSize
} from './camera-controller.js'
