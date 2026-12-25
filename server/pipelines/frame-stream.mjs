/**
 * Track streams barrel entry point (re-exporting focused stage modules under `./frame-stream/`).
 */
export { StreamStore, readySegmentRanges, denseSegmentRanges, publicManifest, handleStreamRequest } from '../asset-store/stream-store.mjs';
export {
  SEGMENT_FRAMES,
  SPARSE_STRIDE,
  STREAM_DECODER_BUDGET,
  STREAM_POOL_DEFAULT,
  STREAM_POOL_MAX,
  REPLACED_DELETE_MS,
  STREAM_CODE_VERSION,
  LOCAL_OVERFLOW_PX,
  MEASURE_PAD_PX,
  TIGHT_WIDEN_MARGIN_PX,
  TIGHTEN_MIN_SAVING,
  QUEUE_SEGMENT_ATTEMPTS,
  streamsEnabled,
  BELOW_STREAMS_DEFAULT,
  belowStreamsEnabled,
  BELOW_DISCARD_SHOT,
  BELOW_SKIPPED,
  streamDecoderBudget,
  streamPoolLimit,
} from './frame-stream/config.mjs';
export {
  topLevelBoxes,
  findBox,
  splitFmp4,
  codecOfAvcC,
  initInfo,
  segmentInfo,
  pngAlphaBox,
  intersectRect,
  unionRect,
  padRect,
  rectArea,
  isBox,
  extendSides,
  tightOverflowSides,
  evenRect,
} from './frame-stream/fmp4-geometry.mjs';
export {
  streamEligible,
  graphCardWithInputs,
  soloStreamKind,
  BELOW_STREAM_RULES,
  belowStreamEligible,
  groupStreams,
  peakConcurrency,
  paintLayers,
  localPlacement,
  streamNeedsReplay,
  planStreams,
  relockStreams,
  queueStreamOf,
  planListStreams,
  isolatedStreamProject,
  belowLayerExtra,
  belowLayerMark,
  isolatedBelowProject,
} from './frame-stream/planner.mjs';
export {
  encoderParamsHash,
  segmentSignature,
  streamAdoption,
  anchorManifest,
} from './frame-stream/adoption.mjs';
export {
  StreamProducer,
  hasStreamLibrary,
} from './frame-stream/producer.mjs';
