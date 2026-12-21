/**
 * Scene-graph hit testing.
 *
 * A node's `SceneTransform` maps its local box `(0..width, 0..height)` into
 * its parent's coordinate space:
 *
 *   parent = T(x + w/2, y + h/2) · R(rotation) · S(flipH ? -1 : 1, flipV ? -1 : 1) · T(-w/2, -h/2)
 *
 * where `R` is the canvas/CSS clockwise rotation (y axis points down). The
 * inverse used below subtracts the center, rotates by `-rotation`, applies the
 * flip signs (their own inverse) and adds the half extent back.
 *
 * Groups are containers only: their own box does not produce a hit, so a
 * point inside a group that misses every child falls through to whatever is
 * beneath the group. `path` runs from the top-level ancestor to the leaf.
 */

import type { SceneNode, SlideScene } from "../scene/types.ts";

export interface HitResult {
  /** The topmost leaf node whose local box contains the point. */
  node: SceneNode;
  /** Ancestors from top-level to `node` (inclusive; `path[path.length - 1] === node`). */
  path: SceneNode[];
  /** Hit point in the node's local coordinate space (px inside its box). */
  localX: number;
  localY: number;
}

/** Shared recursive walk: `path` is mutated (pushed/popped) during traversal. */
function hitNodes(
  nodes: readonly SceneNode[],
  x: number,
  y: number,
  path: SceneNode[],
): HitResult | undefined {
  // Topmost (last) to bottommost (first) in z-order.
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i];
    if (node === undefined) continue;
    // Defensive: future nodes may carry a `hidden` flag not present in the type.
    if ((node as { hidden?: unknown }).hidden === true) continue;

    const t = node.transform;
    const w = t.width;
    const h = t.height;
    // Skips zero-size, negative and NaN extents; rejects infinite dimensions.
    if (!(w > 0) || !(h > 0)) continue;
    if (
      !Number.isFinite(w) ||
      !Number.isFinite(h) ||
      !Number.isFinite(t.x) ||
      !Number.isFinite(t.y) ||
      !Number.isFinite(t.rotation)
    ) {
      continue;
    }

    const dx = x - (t.x + w / 2);
    const dy = y - (t.y + h / 2);
    const theta = (t.rotation * Math.PI) / 180;
    const cos = Math.cos(theta);
    const sin = Math.sin(theta);
    // Inverse rotation: R(-theta) = [[cos, sin], [-sin, cos]].
    const rx = dx * cos + dy * sin;
    const ry = -dx * sin + dy * cos;
    const localX = (t.flipH ? -rx : rx) + w / 2;
    const localY = (t.flipV ? -ry : ry) + h / 2;
    // Inclusive bounds; also rejects NaN local coordinates.
    if (!(localX >= 0 && localY >= 0 && localX <= w && localY <= h)) {
      continue;
    }

    path.push(node);
    if (node.kind === "group") {
      const hit = hitNodes(node.children, localX, localY, path);
      if (hit !== undefined) return hit;
      path.pop();
      continue;
    }
    return { node, path: path.slice(), localX, localY };
  }
  return undefined;
}

/**
 * Returns the topmost leaf node at slide coordinates `(x, y)`, or `undefined`
 * if the point misses every node. Pure; allocates only the result on a hit.
 */
export function hitTest(
  scene: SlideScene,
  x: number,
  y: number,
): HitResult | undefined {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
  return hitNodes(scene.nodes, x, y, []);
}
