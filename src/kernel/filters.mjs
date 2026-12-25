export * from '../../shared/kernel/filters.mjs';
import { ensureSvgFilter as ensureSvgFilterShared, cssFilter as cssFilterShared } from '../../shared/kernel/filters.mjs';
const defaultDoc = () => (typeof document === "undefined" ? null : document);
export function ensureSvgFilter(op, doc = defaultDoc()) { return ensureSvgFilterShared(op, doc); }
export function cssFilter(ops, pxScale = 1, doc = defaultDoc()) { return cssFilterShared(ops, pxScale, doc); }
