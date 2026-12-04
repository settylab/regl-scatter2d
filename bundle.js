'use strict';

const rgba = require('color-normalize');
const getBounds = require('array-bounds');
const colorId = require('color-id');
const cluster = require('@plotly/point-cluster');
const glslify = require('glslify');
const pick = require('pick-by-alias');
const updateDiff = require('update-diff');
const flatten = require('flatten-vertex-data');
const f32 = require('to-float32');
const parseRect = require('parse-rect');
var scatter = Scatter;
function Scatter(regl, options) {
  if (!(this instanceof Scatter)) return new Scatter(regl, options);
  if (typeof regl === 'function') {
    if (!options) options = {};
    options.regl = regl;
  } else {
    options = regl;
    regl = null;
  }
  if (options && options.length) options.positions = options;
  regl = options.regl;

  // persistent variables
  let gl = regl._gl,
    paletteTexture,
    palette = [],
    paletteIds = {},
    // state
    groups = [],
    // textures for marker keys
    markerTextures = [null],
    markerCache = [null];
  const maxColors = 255,
    maxSize = 100;
  this.tooManyColors = false;

  // texture with color palette
  paletteTexture = regl.texture({
    data: new Uint8Array(maxColors * 4),
    width: maxColors,
    height: 1,
    type: 'uint8',
    format: 'rgba',
    wrapS: 'clamp',
    wrapT: 'clamp',
    mag: 'nearest',
    min: 'nearest'
  });
  Object.assign(this, {
    regl,
    gl,
    groups,
    markerCache,
    markerTextures,
    palette,
    paletteIds,
    paletteTexture,
    maxColors,
    maxSize,
    // GPU segments of {x, y} typed positions, per source ArrayBuffer
    xyPool: new Map(),
    canvas: gl.canvas
  });
  this.update(options);

  // common shader options
  let shaderOptions = {
    uniforms: {
      constPointSize: !!options.constPointSize,
      opacity: regl.prop('opacity'),
      paletteSize: (ctx, prop) => [this.tooManyColors ? 0 : maxColors, paletteTexture.height],
      pixelRatio: regl.context('pixelRatio'),
      scale: regl.prop('scale'),
      scaleFract: regl.prop('scaleFract'),
      translate: regl.prop('translate'),
      translateFract: regl.prop('translateFract'),
      markerTexture: regl.prop('markerTexture'),
      paletteTexture: paletteTexture
    },
    attributes: {
      // FIXME: optimize these parts
      x: (ctx, prop) => prop.xAttr || {
        buffer: prop.positionBuffer,
        stride: 8,
        offset: 0
      },
      y: (ctx, prop) => prop.yAttr || {
        buffer: prop.positionBuffer,
        stride: 8,
        offset: 4
      },
      xFract: (ctx, prop) => prop.xAttr || prop.fractZero ? {
        constant: [0, 0]
      } : {
        buffer: prop.positionFractBuffer,
        stride: 8,
        offset: 0
      },
      yFract: (ctx, prop) => prop.yAttr || prop.fractZero ? {
        constant: [0, 0]
      } : {
        buffer: prop.positionFractBuffer,
        stride: 8,
        offset: 4
      },
      size: (ctx, prop) => prop.size.length ? {
        buffer: prop.sizeBuffer,
        stride: 2,
        offset: 2 * (prop.at || 0)
      } : {
        constant: [Math.round(prop.size * 255 / this.maxSize)]
      },
      borderSize: (ctx, prop) => prop.borderSize.length ? {
        buffer: prop.sizeBuffer,
        stride: 2,
        offset: 1 + 2 * (prop.at || 0)
      } : {
        constant: [Math.round(prop.borderSize * 255 / this.maxSize)]
      },
      colorId: (ctx, prop) => prop.color.length ? {
        buffer: prop.colorBuffer,
        stride: this.tooManyColors ? 8 : 4,
        offset: (this.tooManyColors ? 8 : 4) * (prop.at || 0)
      } : {
        constant: this.tooManyColors ? palette.slice(prop.color * 4, prop.color * 4 + 4) : [prop.color]
      },
      borderColorId: (ctx, prop) => prop.borderColor.length ? {
        buffer: prop.colorBuffer,
        stride: this.tooManyColors ? 8 : 4,
        offset: (this.tooManyColors ? 4 : 2) + (this.tooManyColors ? 8 : 4) * (prop.at || 0)
      } : {
        constant: this.tooManyColors ? palette.slice(prop.borderColor * 4, prop.borderColor * 4 + 4) : [prop.borderColor]
      },
      isActive: (ctx, prop) => prop.activation === true ? {
        constant: [1]
      } : prop.activation ? prop.at ? {
        buffer: prop.activation,
        offset: prop.at
      } : prop.activation : {
        constant: [0]
      }
    },
    blend: {
      enable: true,
      color: [0, 0, 0, 1],
      // photoshop blending
      func: {
        srcRGB: 'src alpha',
        dstRGB: 'one minus src alpha',
        srcAlpha: 'one minus dst alpha',
        dstAlpha: 'one'
      }
    },
    scissor: {
      enable: true,
      box: regl.prop('viewport')
    },
    viewport: regl.prop('viewport'),
    stencil: {
      enable: false
    },
    depth: {
      enable: false
    },
    elements: regl.prop('elements'),
    count: regl.prop('count'),
    offset: regl.prop('offset'),
    primitive: 'points'
  };

  // draw sdf-marker
  let markerOptions = Object.assign({}, shaderOptions);
  markerOptions.frag = glslify(["precision highp float;\n#define GLSLIFY 1\n\nuniform float opacity;\nuniform sampler2D markerTexture;\n\nvarying vec4 fragColor, fragBorderColor;\nvarying float fragWidth, fragBorderColorLevel, fragColorLevel;\n\nfloat smoothStep(float x, float y) {\n  return 1.0 / (1.0 + exp(50.0*(x - y)));\n}\n\nvoid main() {\n  float dist = texture2D(markerTexture, gl_PointCoord).r, delta = fragWidth;\n\n  // max-distance alpha\n  if (dist < 0.003) discard;\n\n  // null-border case\n  if (fragBorderColorLevel == fragColorLevel || fragBorderColor.a == 0.) {\n    float colorAmt = smoothstep(.5 - delta, .5 + delta, dist);\n    gl_FragColor = vec4(fragColor.rgb, colorAmt * fragColor.a * opacity);\n  }\n  else {\n    float borderColorAmt = smoothstep(fragBorderColorLevel - delta, fragBorderColorLevel + delta, dist);\n    float colorAmt = smoothstep(fragColorLevel - delta, fragColorLevel + delta, dist);\n\n    vec4 color = fragBorderColor;\n    color.a *= borderColorAmt;\n    color = mix(color, fragColor, colorAmt);\n    color.a *= opacity;\n\n    gl_FragColor = color;\n  }\n\n}\n"]);
  markerOptions.vert = glslify(["precision highp float;\n#define GLSLIFY 1\n\nattribute float x, y, xFract, yFract;\nattribute float size, borderSize;\nattribute vec4 colorId, borderColorId;\nattribute float isActive;\n\n// `invariant` effectively turns off optimizations for the position.\n// We need this because -fast-math on M1 Macs is re-ordering\n// floating point operations in a way that causes floating point\n// precision limits to put points in the wrong locations.\ninvariant gl_Position;\n\nuniform bool constPointSize;\nuniform float pixelRatio;\nuniform vec2 scale, scaleFract, translate, translateFract, paletteSize;\nuniform sampler2D paletteTexture;\n\nconst float maxSize = 100.;\nconst float borderLevel = .5;\n\nvarying vec4 fragColor, fragBorderColor;\nvarying float fragPointSize, fragBorderRadius, fragWidth, fragBorderColorLevel, fragColorLevel;\n\nfloat pointSizeScale = (constPointSize) ? 2. : pixelRatio;\n\nbool isDirect = (paletteSize.x < 1.);\n\nvec4 getColor(vec4 id) {\n  return isDirect ? id / 255. : texture2D(paletteTexture,\n    vec2(\n      (id.x + .5) / paletteSize.x,\n      (id.y + .5) / paletteSize.y\n    )\n  );\n}\n\nvoid main() {\n  // ignore inactive points\n  if (isActive == 0.) return;\n\n  vec2 position = vec2(x, y);\n  vec2 positionFract = vec2(xFract, yFract);\n\n  vec4 color = getColor(colorId);\n  vec4 borderColor = getColor(borderColorId);\n\n  float size = size * maxSize / 255.;\n  float borderSize = borderSize * maxSize / 255.;\n\n  gl_PointSize = 2. * size * pointSizeScale;\n  fragPointSize = size * pixelRatio;\n\n  vec2 pos = (position + translate) * scale\n      + (positionFract + translateFract) * scale\n      + (position + translate) * scaleFract\n      + (positionFract + translateFract) * scaleFract;\n\n  gl_Position = vec4(pos * 2. - 1., 0., 1.);\n\n  fragColor = color;\n  fragBorderColor = borderColor;\n  fragWidth = 1. / gl_PointSize;\n\n  fragBorderColorLevel = clamp(borderLevel - borderLevel * borderSize / size, 0., 1.);\n  fragColorLevel = clamp(borderLevel + (1. - borderLevel) * borderSize / size, 0., 1.);\n}\n"]);
  this.drawMarker = regl(markerOptions);

  // draw circle
  let circleOptions = Object.assign({}, shaderOptions);
  circleOptions.frag = glslify(["precision highp float;\n#define GLSLIFY 1\n\nvarying vec4 fragColor, fragBorderColor;\nvarying float fragBorderRadius, fragWidth;\n\nuniform float opacity;\n\nfloat smoothStep(float edge0, float edge1, float x) {\n\tfloat t;\n\tt = clamp((x - edge0) / (edge1 - edge0), 0.0, 1.0);\n\treturn t * t * (3.0 - 2.0 * t);\n}\n\nvoid main() {\n\tfloat radius, alpha = 1.0, delta = fragWidth;\n\n\tradius = length(2.0 * gl_PointCoord.xy - 1.0);\n\n\tif (radius > 1.0 + delta) {\n\t\tdiscard;\n\t}\n\n\talpha -= smoothstep(1.0 - delta, 1.0 + delta, radius);\n\n\tfloat borderRadius = fragBorderRadius;\n\tfloat ratio = smoothstep(borderRadius - delta, borderRadius + delta, radius);\n\tvec4 color = mix(fragColor, fragBorderColor, ratio);\n\tcolor.a *= alpha * opacity;\n\tgl_FragColor = color;\n}\n"]);
  circleOptions.vert = glslify(["precision highp float;\n#define GLSLIFY 1\n\nattribute float x, y, xFract, yFract;\nattribute float size, borderSize;\nattribute vec4 colorId, borderColorId;\nattribute float isActive;\n\n// `invariant` effectively turns off optimizations for the position.\n// We need this because -fast-math on M1 Macs is re-ordering\n// floating point operations in a way that causes floating point\n// precision limits to put points in the wrong locations.\ninvariant gl_Position;\n\nuniform bool constPointSize;\nuniform float pixelRatio;\nuniform vec2 paletteSize, scale, scaleFract, translate, translateFract;\nuniform sampler2D paletteTexture;\n\nconst float maxSize = 100.;\n\nvarying vec4 fragColor, fragBorderColor;\nvarying float fragBorderRadius, fragWidth;\n\nfloat pointSizeScale = (constPointSize) ? 2. : pixelRatio;\n\nbool isDirect = (paletteSize.x < 1.);\n\nvec4 getColor(vec4 id) {\n  return isDirect ? id / 255. : texture2D(paletteTexture,\n    vec2(\n      (id.x + .5) / paletteSize.x,\n      (id.y + .5) / paletteSize.y\n    )\n  );\n}\n\nvoid main() {\n  // ignore inactive points\n  if (isActive == 0.) return;\n\n  vec2 position = vec2(x, y);\n  vec2 positionFract = vec2(xFract, yFract);\n\n  vec4 color = getColor(colorId);\n  vec4 borderColor = getColor(borderColorId);\n\n  float size = size * maxSize / 255.;\n  float borderSize = borderSize * maxSize / 255.;\n\n  gl_PointSize = (size + borderSize) * pointSizeScale;\n\n  vec2 pos = (position + translate) * scale\n      + (positionFract + translateFract) * scale\n      + (position + translate) * scaleFract\n      + (positionFract + translateFract) * scaleFract;\n\n  gl_Position = vec4(pos * 2. - 1., 0., 1.);\n\n  fragBorderRadius = 1. - 2. * borderSize / (size + borderSize);\n  fragColor = color;\n  fragBorderColor = borderColor.a == 0. || borderSize == 0. ? vec4(color.rgb, 0.) : borderColor;\n  fragWidth = 1. / gl_PointSize;\n}\n"]);
  this.drawCircle = regl(circleOptions);
}

// single pass defaults
Scatter.defaults = {
  color: 'black',
  borderColor: 'transparent',
  borderSize: 0,
  size: 12,
  opacity: 1,
  marker: undefined,
  viewport: null,
  range: null,
  pixelSize: null,
  count: 0,
  offset: 0,
  bounds: null,
  positions: [],
  snap: 1e4
};

// update & redraw
Scatter.prototype.render = function (...args) {
  if (args.length) {
    this.update(...args);
  }
  this.draw();
  return this;
};

// draw all groups or only indicated ones
Scatter.prototype.draw = function (...args) {
  let {
    groups
  } = this;

  // if directly array passed - treat as passes
  if (args.length === 1 && Array.isArray(args[0]) && (args[0][0] === null || Array.isArray(args[0][0]))) {
    args = args[0];
  }

  // FIXME: remove once https://github.com/regl-project/regl/issues/474 resolved
  this.regl._refresh();
  if (args.length) {
    for (let i = 0; i < args.length; i++) {
      this.drawItem(i, args[i]);
    }
  }
  // draw all passes
  else {
    groups.forEach((group, i) => {
      this.drawItem(i);
    });
  }
  return this;
};

// draw specific scatter group
Scatter.prototype.drawItem = function (id, els) {
  let {
    groups
  } = this;
  let group = groups[id];

  // debug viewport
  // let { viewport } = group
  // gl.enable(gl.SCISSOR_TEST);
  // gl.scissor(viewport.x, viewport.y, viewport.width, viewport.height);
  // gl.clearColor(0, 0, 0, .5);
  // gl.clear(gl.COLOR_BUFFER_BIT);

  if (typeof els === 'number') {
    id = els;
    group = groups[els];
    els = null;
  }
  if (!(group && group.count && group.opacity)) return;

  // draw circles
  if (group.activation[0]) {
    // TODO: optimize this performance by making groups and regl.this props
    this.drawCircle(this.getMarkerDrawOptions(0, group, els));
  }

  // draw all other available markers
  let batch = [];
  for (let i = 1; i < group.activation.length; i++) {
    if (!group.activation[i] || group.activation[i] !== true && !group.activation[i].data.length) continue;
    batch.push(...this.getMarkerDrawOptions(i, group, els));
  }
  if (batch.length) {
    this.drawMarker(batch);
  }
};

// Level of detail at draw time: three calls for a caller that draws a preview of every k-th point
// first and the full picture later, in parts. `skip` (optional): a sparse array, true for a group to leave out.

// lodCount: the points the groups hold, or -1 when they cannot be drawn by drawStride and drawRange
// (a group with a cluster tree, or no 32-bit element indices). `counts` (optional, sparse) gives a
// group's count in place of its own.
Scatter.prototype.lodCount = function (skip, counts) {
  let {
    groups
  } = this;
  let n = 0;
  if (!this.regl.hasExtension('oes_element_index_uint')) return -1;
  for (let i = 0; i < groups.length; i++) {
    let group = groups[i];
    if (!group || skip && skip[i] || !(group.count && group.opacity)) continue;
    if (group.tree) return -1;
    n += counts && counts[i] >= 0 ? counts[i] : group.count;
  }
  return n;
};

// the markers of `items` ({group, over}: a group and the draw props that replace its own), in their
// order, as drawItem draws them; the circles of consecutive groups go out as one batch
Scatter.prototype.drawLodItems = function (items) {
  let circles = [];
  this.regl._refresh();
  for (let k = 0; k < items.length; k++) {
    let {
      group,
      over
    } = items[k];
    if (group.activation[0]) {
      circles.push(Object.assign({}, group, over, {
        markerTexture: this.markerTextures[0],
        activation: group.activation[0]
      }));
    }
    let batch = [];
    for (let i = 1; i < group.activation.length; i++) {
      if (!group.activation[i] || group.activation[i] !== true && !group.activation[i].data.length) continue;
      batch.push(Object.assign({}, group, over, {
        markerTexture: this.markerTextures[i],
        activation: group.activation[i]
      }));
    }
    if (batch.length) {
      if (circles.length) {
        this.drawCircle(circles);
        circles = [];
      }
      this.drawMarker(batch);
    }
  }
  if (circles.length) this.drawCircle(circles);
};

// drawStride: every k-th point (index 0, k, 2k, ...) of every group, through one static index buffer
// that all groups share (as long as the longest draw needs, kept until k or that length changes).
// A group in pieces (its {x, y} positions lie in several segments) is drawn piece by piece: a piece
// starts at its first point whose index in the group is a multiple of k, by moving where its
// attributes are read from.
// A translucent group is drawn with a higher opacity, so that the preview is as dense as the full
// picture: k points of alpha a on one pixel cover 1 - (1 - a)^k of it, and the one point that stands
// for them gets that alpha. This holds where the points left out lie like the points kept. A group of
// alpha 1 is drawn as it is. `plain` (optional): true draws every group as it is.
Scatter.prototype.drawStride = function (k, skip, plain) {
  let {
    groups
  } = this;
  let maxCount = 0;
  let items = [];
  for (let i = 0; i < groups.length; i++) {
    let group = groups[i];
    if (!group || skip && skip[i] || !(group.count && group.opacity)) continue;
    if (!group.pieces) {
      let count = Math.ceil(group.count / k);
      if (count > maxCount) maxCount = count;
      items.push({
        group,
        over: {
          count,
          offset: 0
        }
      });
      continue;
    }
    for (let j = 0; j < group.pieces.length; j++) {
      let piece = group.pieces[j];
      let first = Math.ceil(piece.at / k) * k - piece.at;
      if (first >= piece.count) continue;
      let count = Math.ceil((piece.count - first) / k);
      if (count > maxCount) maxCount = count;
      items.push({
        group,
        over: {
          count,
          offset: 0,
          at: piece.at + first,
          xAttr: {
            buffer: piece.xAttr.buffer,
            offset: piece.xAttr.offset + 4 * first,
            stride: 4
          },
          yAttr: {
            buffer: piece.yAttr.buffer,
            offset: piece.yAttr.offset + 4 * first,
            stride: 4
          }
        }
      });
    }
  }
  if (!items.length) return this;
  if (!this.lodElements || this.lodStride !== k || this.lodLength < maxCount) {
    let index = new Uint32Array(maxCount);
    for (let i = 0; i < maxCount; i++) index[i] = i * k;
    if (this.lodElements) this.lodElements.destroy();
    this.lodElements = this.regl.elements({
      data: index,
      type: 'uint32',
      primitive: 'points',
      usage: 'static'
    });
    this.lodStride = k;
    this.lodLength = maxCount;
  }
  for (let i = 0; i < items.length; i++) {
    let {
      group,
      over
    } = items[i];
    over.elements = this.lodElements;
    if (plain) continue;
    let alpha = this.lodAlpha(group) * group.opacity;
    if (alpha > 0 && alpha < 1) over.opacity = group.opacity * (1 - Math.pow(1 - alpha, k)) / alpha;
  }
  this.drawLodItems(items);
  return this;
};

// the alpha of the fill of a group, 0 to 1: of its one color, or the mean over its points (kept until
// the group gets other colors)
Scatter.prototype.lodAlpha = function (group) {
  let {
    palette
  } = this;
  let color = group.color;
  if (group.lodAlphaOf === color) return group.lodAlphaValue;
  let alpha;
  if (color.length) {
    let sum = 0;
    for (let i = 0; i < color.length; i++) sum += palette[color[i] * 4 + 3];
    alpha = sum / (255 * color.length);
  } else alpha = palette[color * 4 + 3] / 255;
  group.lodAlphaOf = color;
  group.lodAlphaValue = alpha;
  return alpha;
};

// drawRange: the next `budget` points of the full draw, in the full draw's order. `at` = {g, off}
// (group index and point offset, {g: 0, off: 0} to start) is moved on. Returns true when every
// group is drawn.
Scatter.prototype.drawRange = function (at, budget, skip) {
  let {
    groups
  } = this;
  let items = [];
  while (budget > 0 && at.g < groups.length) {
    let group = groups[at.g];
    if (!group || skip && skip[at.g] || !(group.count && group.opacity)) {
      at.g++;
      at.off = 0;
      continue;
    }
    let count = Math.min(budget, group.count - at.off);
    if (!group.pieces) items.push({
      group,
      over: {
        offset: at.off,
        count
      }
    });else {
      // the points at.off to at.off + count of a group in pieces: the part of each piece that holds them
      for (let j = 0; j < group.pieces.length; j++) {
        let piece = group.pieces[j];
        let from = Math.max(at.off, piece.at);
        let to = Math.min(at.off + count, piece.at + piece.count);
        if (to > from) {
          items.push({
            group,
            over: {
              offset: from - piece.at,
              count: to - from,
              at: piece.at,
              xAttr: piece.xAttr,
              yAttr: piece.yAttr
            }
          });
        }
      }
    }
    budget -= count;
    at.off += count;
    if (at.off >= group.count) {
      at.g++;
      at.off = 0;
    }
  }
  if (items.length) this.drawLodItems(items);
  return at.g >= groups.length;
};

// get options for the marker ids
Scatter.prototype.getMarkerDrawOptions = function (markerId, group, elements) {
  let {
    range,
    tree,
    viewport,
    activation,
    selectionBuffer,
    count
  } = group;

  // a group whose {x, y} typed positions lie in several GPU segments is drawn
  // piece by piece, in point order (elements are split by piece)
  if (!tree && group.pieces) {
    return group.pieces.map(piece => {
      let over = {
        markerTexture: this.markerTextures[markerId],
        activation: activation[markerId],
        xAttr: piece.xAttr,
        yAttr: piece.yAttr,
        at: piece.at,
        count: piece.count,
        offset: 0
      };
      if (elements) {
        let els = [];
        for (let i = 0; i < elements.length; i++) {
          let id = elements[i] - piece.at;
          if (id >= 0 && id < piece.count) els.push(id);
        }
        over.elements = els;
        over.count = els.length;
      }
      return Object.assign({}, group, over);
    }).filter(o => o.count > 0);
  }

  // direct points
  if (!tree) {
    // if elements array - draw unclustered points
    if (elements) {
      return [Object.assign({}, group, {
        markerTexture: this.markerTextures[markerId],
        activation: activation[markerId],
        count: elements.length,
        elements,
        offset: 0
      })];
    }
    return [Object.assign({}, group, {
      markerTexture: this.markerTextures[markerId],
      activation: activation[markerId],
      offset: 0
    })];
  }

  // clustered points
  let batch = [];
  let lod = tree.range(range, {
    lod: true,
    px: [(range[2] - range[0]) / viewport.width, (range[3] - range[1]) / viewport.height]
  });

  // enable elements by using selection buffer
  if (elements) {
    let markerActivation = activation[markerId];
    let mask = markerActivation.data;
    let data = new Uint8Array(count);
    for (let i = 0; i < elements.length; i++) {
      let id = elements[i];
      data[id] = mask ? mask[id] : 1;
    }
    // the selection buffer is allocated on the first draw with elements,
    // not with every positions update
    if (group.selectionSize !== count) {
      selectionBuffer({
        data: data,
        type: 'uint8',
        usage: 'stream'
      });
      group.selectionSize = count;
    } else selectionBuffer.subdata(data);
  }
  for (let l = lod.length; l--;) {
    let [from, to] = lod[l];
    batch.push(Object.assign({}, group, {
      markerTexture: this.markerTextures[markerId],
      activation: elements ? selectionBuffer : activation[markerId],
      offset: from,
      count: to - from
    }));
  }
  return batch;
};

// update groups options
Scatter.prototype.update = function (...args) {
  if (!args.length) return;

  // passes are as single array
  if (args.length === 1 && Array.isArray(args[0])) args = args[0];
  let {
    groups,
    gl,
    regl,
    maxSize,
    maxColors,
    palette
  } = this;

  // a group whose typed positions are given again in another slot (the passes
  // were reordered) moves there with its buffers, so nothing is uploaded again
  let moved = rematchGroups(groups, args);
  if (moved) groups = moved;

  // upload what the {x, y} typed positions of this update need
  let hasXY = this.syncXY(groups, args);
  this.groups = groups = args.map((options, i) => {
    let group = groups[i];
    if (options === undefined) return group;
    if (options === null) options = {
      positions: null
    };else if (typeof options === 'function') options = {
      ondraw: options
    };else if (typeof options[0] === 'number') options = {
      positions: options
    };

    // copy options to avoid mutation & handle aliases
    options = pick(options, {
      positions: 'positions data points',
      snap: 'snap cluster lod tree',
      size: 'sizes size radius',
      borderSize: 'borderSizes borderSize border-size bordersize borderWidth borderWidths border-width borderwidth stroke-width strokeWidth strokewidth outline',
      color: 'colors color fill fill-color fillColor',
      borderColor: 'borderColors borderColor stroke stroke-color strokeColor',
      marker: 'markers marker shape',
      range: 'range dataBox databox',
      viewport: 'viewport viewPort viewBox viewbox',
      opacity: 'opacity alpha transparency',
      bounds: 'bound bounds boundaries limits',
      tooManyColors: 'tooManyColors palette paletteMode optimizePalette enablePalette'
    });
    if (options.positions === null) options.positions = [];
    if (options.tooManyColors != null) this.tooManyColors = options.tooManyColors;
    if (!group) {
      groups[i] = group = {
        id: i,
        scale: null,
        translate: null,
        scaleFract: null,
        translateFract: null,
        // buffers for active markers
        activation: [],
        // buffer for filtered markers
        selectionBuffer: regl.buffer({
          data: new Uint8Array(0),
          usage: 'stream',
          type: 'uint8'
        }),
        // buffers with data: it is faster to switch them per-pass
        // than provide one congregate buffer
        sizeBuffer: regl.buffer({
          data: new Uint8Array(0),
          usage: 'dynamic',
          type: 'uint8'
        }),
        colorBuffer: regl.buffer({
          data: new Uint8Array(0),
          usage: 'dynamic',
          type: 'uint8'
        }),
        positionBuffer: regl.buffer({
          data: new Uint8Array(0),
          usage: 'dynamic',
          type: 'float'
        }),
        positionFractBuffer: regl.buffer({
          data: new Uint8Array(0),
          usage: 'dynamic',
          type: 'float'
        })
      };
      options = Object.assign({}, Scatter.defaults, options);
    }

    // force update triggers
    if (options.positions && !('marker' in options)) {
      options.marker = group.marker;
      delete group.marker;
    }

    // updating markers cause recalculating snapping
    if (options.marker && !('positions' in options)) {
      options.positions = group.positions;
      delete group.positions;
    }

    // global count of points
    let hasSize = 0,
      hasColor = 0;
    updateDiff(group, options, [{
      snap: true,
      size: (s, group) => {
        if (s == null) s = Scatter.defaults.size;
        hasSize += s && s.length ? 1 : 0;
        return s;
      },
      borderSize: (s, group) => {
        if (s == null) s = Scatter.defaults.borderSize;
        hasSize += s && s.length ? 1 : 0;
        return s;
      },
      opacity: parseFloat,
      // add colors to palette, save references
      color: (c, group) => {
        if (c == null) c = Scatter.defaults.color;
        c = this.updateColor(c);
        hasColor++;
        return c;
      },
      borderColor: (c, group) => {
        if (c == null) c = Scatter.defaults.borderColor;
        c = this.updateColor(c);
        hasColor++;
        return c;
      },
      bounds: (bounds, group, options) => {
        if (!('range' in options)) options.range = null;
        return bounds;
      },
      positions: (positions, group, options) => {
        let {
          snap
        } = group;
        let {
          positionBuffer,
          positionFractBuffer,
          selectionBuffer
        } = group;

        // x and y as typed arrays ({x, y, count, rev}): syncXY has uploaded
        // them, and the draw reads them at their offsets
        if (isFloat32Array(positions.x) && isFloat32Array(positions.y)) {
          group.xy = positions;
          group.count = positions.count == null ? Math.min(positions.x.length, positions.y.length) : positions.count;
          group.bounds = null;
          group.tree = null;
          if (group.fractSize) positionFractBuffer({
            data: new Uint8Array(0),
            usage: 'dynamic',
            type: 'float'
          });
          group.fractSize = 0;
          if (group.positionSize) positionBuffer({
            data: new Uint8Array(0),
            usage: 'dynamic',
            type: 'float'
          });
          group.positionSize = 0;

          // reset marker
          if (!options.marker && !group.marker) {
            delete group.marker;
            options.marker = null;
          }
          return positions;
        }
        group.xy = group.xAttr = group.yAttr = group.pieces = null;

        // separate buffers for x/y coordinates
        if (positions.x || positions.y) {
          if (positions.x.length) {
            group.xAttr = {
              buffer: regl.buffer(positions.x),
              offset: 0,
              stride: 4,
              count: positions.x.length
            };
          } else {
            group.xAttr = {
              buffer: positions.x.buffer,
              offset: positions.x.offset * 4 || 0,
              stride: (positions.x.stride || 1) * 4,
              count: positions.x.count
            };
          }
          if (positions.y.length) {
            group.yAttr = {
              buffer: regl.buffer(positions.y),
              offset: 0,
              stride: 4,
              count: positions.y.length
            };
          } else {
            group.yAttr = {
              buffer: positions.y.buffer,
              offset: positions.y.offset * 4 || 0,
              stride: (positions.y.stride || 1) * 4,
              count: positions.y.count
            };
          }
          group.count = Math.max(group.xAttr.count, group.yAttr.count);
          return positions;
        }

        // typed positions are kept as given: no copy, and the same array
        // given again is recognised as unchanged
        let isFloat32 = positions instanceof Float32Array;
        if (!isFloat32 && !(positions instanceof Float64Array)) positions = flatten(positions, 'float64');
        let count = group.count = Math.floor(positions.length / 2);
        let bounds = group.bounds = count ? getBounds(positions, 2) : null;

        // if range is not provided updated - recalc it
        if (!options.range && !group.range) {
          delete group.range;
          options.range = bounds;
        }

        // reset marker
        if (!options.marker && !group.marker) {
          delete group.marker;
          options.marker = null;
        }

        // build cluster tree if required
        if (snap && (snap === true || count > snap)) {
          group.tree = cluster(positions, {
            bounds
          });
        }
        // existing tree instance
        else if (snap && snap.length) {
          group.tree = snap;
        }
        if (group.tree) {
          let opts = {
            primitive: 'points',
            usage: 'static',
            data: group.tree,
            type: 'uint32'
          };
          if (group.elements) group.elements(opts);else group.elements = regl.elements(opts);
        }

        // update position buffers
        var float_data = f32.float32(positions);
        positionBuffer({
          data: float_data,
          usage: 'dynamic'
        });
        group.positionSize = count;

        // the low half is exactly 0 for every value a float32 holds: it is
        // uploaded only when some value needs it, otherwise the shader reads
        // a constant 0 (the same positions at any zoom, half the GPU memory)
        let fractZero = isFloat32;
        if (!isFloat32) {
          var frac_data = new Float32Array(count * 2);
          fractZero = true;
          for (let i = 0, l = frac_data.length; i < l; i++) {
            let fract = positions[i] - float_data[i];
            frac_data[i] = fract;
            if (fract !== 0 && fract === fract) fractZero = false;
          }
        }
        group.fractZero = fractZero;
        if (fractZero) {
          if (group.fractSize) positionFractBuffer({
            data: new Uint8Array(0),
            usage: 'dynamic',
            type: 'float'
          });
          group.fractSize = 0;
        } else {
          positionFractBuffer({
            data: frac_data,
            usage: 'dynamic'
          });
          group.fractSize = count;
        }

        // release the selection buffer; the next draw with elements
        // allocates it at the new size
        if (group.selectionSize) {
          selectionBuffer({
            data: new Uint8Array(0),
            type: 'uint8',
            usage: 'stream'
          });
        }
        group.selectionSize = 0;
        return positions;
      }
    }, {
      // create marker ids corresponding to known marker textures
      marker: (markers, group, options) => {
        let {
          activation
        } = group;

        // reset marker elements
        activation.forEach(buffer => buffer && buffer.destroy && buffer.destroy());
        activation.length = 0;

        // single sdf marker
        if (!markers || typeof markers[0] === 'number') {
          let id = this.addMarker(markers);
          activation[id] = true;
        }

        // per-point markers use mask buffers to enable markers in vert shader
        else {
          let markerMasks = [];
          for (let i = 0, l = Math.min(markers.length, group.count); i < l; i++) {
            let id = this.addMarker(markers[i]);
            if (!markerMasks[id]) markerMasks[id] = new Uint8Array(group.count);

            // enable marker by default
            markerMasks[id][i] = 1;
          }
          for (let id = 0; id < markerMasks.length; id++) {
            if (!markerMasks[id]) continue;
            let opts = {
              data: markerMasks[id],
              type: 'uint8',
              usage: 'static'
            };
            if (!activation[id]) {
              activation[id] = regl.buffer(opts);
            } else {
              activation[id](opts);
            }
            activation[id].data = markerMasks[id];
          }
        }
        return markers;
      },
      range: (range, group, options) => {
        let bounds = group.bounds;

        // FIXME: why do we need this?
        // ({x, y} typed positions have no bounds: they are drawn in the range given)
        if (!bounds && !(group.xy && range)) return;
        if (!range) range = bounds;
        group.scale = [1 / (range[2] - range[0]), 1 / (range[3] - range[1])];
        group.translate = [-range[0], -range[1]];
        group.scaleFract = f32.fract(group.scale);
        group.translateFract = f32.fract(group.translate);
        return range;
      },
      viewport: vp => {
        let rect = parseRect(vp || [gl.drawingBufferWidth, gl.drawingBufferHeight]);

        // normalize viewport to the canvas coordinates
        // rect.y = gl.drawingBufferHeight - rect.height - rect.y

        return rect;
      }
    }]);

    // update size buffer, if needed
    if (hasSize) {
      let {
        count,
        size,
        borderSize,
        sizeBuffer
      } = group;
      let sizes = new Uint8Array(count * 2);
      if (size.length || borderSize.length) {
        for (let i = 0; i < count; i++) {
          // we downscale size to allow for fractions
          sizes[i * 2] = Math.round((size[i] == null ? size : size[i]) * 255 / maxSize);
          sizes[i * 2 + 1] = Math.round((borderSize[i] == null ? borderSize : borderSize[i]) * 255 / maxSize);
        }
      }
      sizeBuffer({
        data: sizes,
        usage: 'dynamic'
      });
    }

    // update color buffer if needed
    if (hasColor) {
      let {
        count,
        color,
        borderColor,
        colorBuffer
      } = group;
      let colors;

      // if too many colors - put colors to buffer directly
      if (this.tooManyColors) {
        if (color.length || borderColor.length) {
          colors = new Uint8Array(count * 8);
          for (let i = 0; i < count; i++) {
            let colorId = color[i];
            colors[i * 8] = palette[colorId * 4];
            colors[i * 8 + 1] = palette[colorId * 4 + 1];
            colors[i * 8 + 2] = palette[colorId * 4 + 2];
            colors[i * 8 + 3] = palette[colorId * 4 + 3];
            let borderColorId = borderColor[i];
            colors[i * 8 + 4] = palette[borderColorId * 4];
            colors[i * 8 + 5] = palette[borderColorId * 4 + 1];
            colors[i * 8 + 6] = palette[borderColorId * 4 + 2];
            colors[i * 8 + 7] = palette[borderColorId * 4 + 3];
          }
        }
      }

      // if limited amount of colors - keep palette color picking
      // that saves significant memory
      else {
        if (color.length || borderColor.length) {
          // we need slight data increase by 2 due to vec4 borderId in shader
          colors = new Uint8Array(count * 4 + 2);
          for (let i = 0; i < count; i++) {
            // put color coords in palette texture
            if (color[i] != null) {
              colors[i * 4] = color[i] % maxColors;
              colors[i * 4 + 1] = Math.floor(color[i] / maxColors);
            }
            if (borderColor[i] != null) {
              colors[i * 4 + 2] = borderColor[i] % maxColors;
              colors[i * 4 + 3] = Math.floor(borderColor[i] / maxColors);
            }
          }
        }
      }
      colorBuffer({
        data: colors || new Uint8Array(0),
        type: 'uint8',
        usage: 'dynamic'
      });
    }
    return group;
  });
  if (hasXY) this.attachXY();
};

// size in bytes of a GPU segment of {x, y} typed positions (a multiple of 4)
Scatter.xySegment = 1 << 26;
function isFloat32Array(v) {
  return Object.prototype.toString.call(v) === '[object Float32Array]';
}

// the {x, y} typed positions an update's options give, if any
function xyOf(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options) || ArrayBuffer.isView(options)) return null;
  let p = options.positions !== undefined ? options.positions : options.data !== undefined ? options.data : options.points;
  return p && isFloat32Array(p.x) && isFloat32Array(p.y) ? p : null;
}
function hasPositions(options) {
  return options === null || options && typeof options === 'object' && (Array.isArray(options) || ArrayBuffer.isView(options) || options.positions !== undefined || options.data !== undefined || options.points !== undefined);
}

// the same data: the same bytes of the same buffers at the same revision,
// whatever view objects carry them
function sameXY(a, b) {
  return !!a && !!b && a.count === b.count && a.rev === b.rev && a.x.buffer === b.x.buffer && a.x.byteOffset === b.x.byteOffset && a.y.buffer === b.y.buffer && a.y.byteOffset === b.y.byteOffset;
}

// {x, y} typed positions live in GPU segments: each source ArrayBuffer is cut
// on a fixed grid of Scatter.xySegment bytes, and a segment holds the bytes of
// its cell that the views of an update reach. A segment is uploaded when a view
// needs bytes it does not hold or the revision changed; views of bytes it holds
// upload nothing. A segment no view reaches is destroyed.
Scatter.prototype.syncXY = function (groups, args) {
  let pool = this.xyPool,
    regl = this.regl,
    S = Scatter.xySegment;
  let need = new Map(),
    any = false,
    rev;
  function want(view, count) {
    let ab = view.buffer,
      lo = view.byteOffset,
      hi = lo + count * 4;
    let cells = need.get(ab);
    if (!cells) need.set(ab, cells = new Map());
    for (let c = Math.floor(lo / S); c * S < hi; c++) {
      let a = Math.max(lo, c * S),
        b = Math.min(hi, (c + 1) * S);
      let cell = cells.get(c);
      if (!cell) cells.set(c, {
        lo: a,
        hi: b
      });else {
        if (a < cell.lo) cell.lo = a;
        if (b > cell.hi) cell.hi = b;
      }
    }
  }
  for (let i = 0; i < args.length; i++) {
    let held = groups[i] && groups[i].xy;
    let p = xyOf(args[i]);
    // options without positions keep the group's
    if (!p && held && !hasPositions(args[i])) p = held;
    if (!p) continue;
    any = true;
    rev = p.rev;
    let n = p.count == null ? Math.min(p.x.length, p.y.length) : p.count;
    want(p.x, n);
    want(p.y, n);
  }
  if (!any && !pool.size) return false;
  pool.forEach((segs, ab) => {
    let cells = need.get(ab);
    segs.forEach((seg, c) => {
      if (cells && cells.has(c)) return;
      seg.buffer.destroy();
      segs.delete(c);
    });
    if (!segs.size) pool.delete(ab);
  });
  need.forEach((cells, ab) => {
    let segs = pool.get(ab);
    if (!segs) pool.set(ab, segs = new Map());
    cells.forEach((cell, c) => {
      let seg = segs.get(c);
      if (seg && seg.rev === rev && cell.lo >= seg.lo && cell.hi <= seg.hi) return;
      let lo = seg && seg.rev === rev ? Math.min(seg.lo, cell.lo) : cell.lo;
      let hi = seg && seg.rev === rev ? Math.max(seg.hi, cell.hi) : cell.hi;
      let data = new Float32Array(ab, lo, (hi - lo) / 4);
      if (seg) seg.buffer({
        data,
        usage: 'static',
        type: 'float'
      });else segs.set(c, seg = {
        buffer: regl.buffer({
          data,
          usage: 'static',
          type: 'float'
        })
      });
      seg.lo = lo;
      seg.hi = hi;
      seg.rev = rev;
    });
  });
  return true;
};

// where each {x, y} group reads its positions: one piece per run of points
// whose x and whose y each lie in one segment
Scatter.prototype.attachXY = function () {
  let pool = this.xyPool,
    S = Scatter.xySegment;
  this.groups.forEach(group => {
    let p = group && group.xy;
    if (!p) return;
    let sx = pool.get(p.x.buffer),
      sy = pool.get(p.y.buffer);
    let bx = p.x.byteOffset,
      by = p.y.byteOffset;
    let pieces = [],
      at = 0,
      n = group.count;
    while (at < n) {
      let cx = Math.floor((bx + 4 * at) / S),
        cy = Math.floor((by + 4 * at) / S);
      let end = Math.min(n, ((cx + 1) * S - bx) / 4, ((cy + 1) * S - by) / 4);
      let ex = sx.get(cx),
        ey = sy.get(cy);
      pieces.push({
        at,
        count: end - at,
        xAttr: {
          buffer: ex.buffer,
          offset: bx + 4 * at - ex.lo,
          stride: 4
        },
        yAttr: {
          buffer: ey.buffer,
          offset: by + 4 * at - ey.lo,
          stride: 4
        }
      });
      at = end;
    }
    group.xAttr = pieces.length ? pieces[0].xAttr : null;
    group.yAttr = pieces.length ? pieces[0].yAttr : null;
    group.pieces = pieces.length > 1 ? pieces : null;
  });
};

// get (and create) marker texture id
Scatter.prototype.addMarker = function (sdf) {
  let {
    markerTextures,
    regl,
    markerCache
  } = this;
  let pos = sdf == null ? 0 : markerCache.indexOf(sdf);
  if (pos >= 0) return pos;

  // convert sdf to 0..255 range
  let distArr;
  if (sdf instanceof Uint8Array || sdf instanceof Uint8ClampedArray) {
    distArr = sdf;
  } else {
    distArr = new Uint8Array(sdf.length);
    for (let i = 0, l = sdf.length; i < l; i++) {
      distArr[i] = sdf[i] * 255;
    }
  }
  let radius = Math.floor(Math.sqrt(distArr.length));
  pos = markerTextures.length;
  markerCache.push(sdf);
  markerTextures.push(regl.texture({
    channels: 1,
    data: distArr,
    radius: radius,
    mag: 'linear',
    min: 'linear'
  }));
  return pos;
};

// register color to palette, return it's index or list of indexes
Scatter.prototype.updateColor = function (colors) {
  let {
    paletteIds,
    palette,
    maxColors
  } = this;
  if (!Array.isArray(colors)) {
    colors = [colors];
  }
  let idx = [];

  // if color groups - flatten them
  if (typeof colors[0] === 'number') {
    let grouped = [];
    if (Array.isArray(colors)) {
      for (let i = 0; i < colors.length; i += 4) {
        grouped.push(colors.slice(i, i + 4));
      }
    } else {
      for (let i = 0; i < colors.length; i += 4) {
        grouped.push(colors.subarray(i, i + 4));
      }
    }
    colors = grouped;
  }
  for (let i = 0; i < colors.length; i++) {
    let color = colors[i];
    color = rgba(color, 'uint8');
    let id = colorId(color, false);

    // if new color - save it
    if (paletteIds[id] == null) {
      let pos = palette.length;
      paletteIds[id] = Math.floor(pos / 4);
      palette[pos] = color[0];
      palette[pos + 1] = color[1];
      palette[pos + 2] = color[2];
      palette[pos + 3] = color[3];
    }
    idx[i] = paletteIds[id];
  }

  // detect if too many colors in palette
  if (!this.tooManyColors && palette.length > maxColors * 4) this.tooManyColors = true;

  // limit max color
  this.updatePalette(palette);

  // keep static index for single-color property
  return idx.length === 1 ? idx[0] : idx;
};
Scatter.prototype.updatePalette = function (palette) {
  if (this.tooManyColors) return;
  let {
    maxColors,
    paletteTexture
  } = this;
  let requiredHeight = Math.ceil(palette.length * .25 / maxColors);

  // pad data
  if (requiredHeight > 1) {
    palette = palette.slice();
    for (let i = palette.length * .25 % maxColors; i < requiredHeight * maxColors; i++) {
      palette.push(0, 0, 0, 0);
    }
  }

  // ensure height
  if (paletteTexture.height < requiredHeight) {
    paletteTexture.resize(maxColors, requiredHeight);
  }

  // update full data
  paletteTexture.subimage({
    width: Math.min(palette.length * .25, maxColors),
    height: requiredHeight,
    data: palette
  }, 0, 0);
};
function destroyGroup(group) {
  group.sizeBuffer.destroy();
  group.positionBuffer.destroy();
  group.positionFractBuffer.destroy();
  group.colorBuffer.destroy();
  group.activation.forEach(b => b && b.destroy && b.destroy());
  group.selectionBuffer.destroy();
  if (group.elements) group.elements.destroy();
}

// the typed positions array an update's options give, if any
function typedPositionsOf(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options) || ArrayBuffer.isView(options)) return null;
  let p = options.positions !== undefined ? options.positions : options.data !== undefined ? options.data : options.points;
  return p && (ArrayBuffer.isView(p) || isFloat32Array(p.x) && isFloat32Array(p.y)) ? p : null;
}

// the groups for an update in which a group's typed positions (the same array
// object) come in another slot; null when none moved, and the update then works
// on the slots as before. Groups left over are reused for slots that bring new
// positions, and destroyed when none is left.
function rematchGroups(groups, args) {
  let n = args.length,
    slot = new Array(n),
    used = new Array(groups.length),
    moved = false;
  for (let i = 0; i < n; i++) {
    let p = typedPositionsOf(args[i]);
    if (!p) continue;
    for (let j = 0; j < groups.length; j++) {
      if (groups[j] && !used[j] && (groups[j].positions === p || sameXY(groups[j].xy, p))) {
        slot[i] = groups[j];
        used[j] = true;
        if (j !== i) moved = true;
        break;
      }
    }
  }
  if (!moved) return null;
  for (let i = 0; i < n; i++) {
    if (!slot[i] && i < groups.length && groups[i] && !used[i]) {
      slot[i] = groups[i];
      used[i] = true;
    }
  }
  let spare = [];
  for (let j = 0; j < groups.length; j++) if (groups[j] && !used[j]) spare.push(groups[j]);
  for (let i = 0; i < n && spare.length; i++) {
    let o = args[i];
    if (!slot[i] && o !== undefined && typeof o !== 'function') slot[i] = spare.pop();
  }
  spare.forEach(destroyGroup);
  for (let i = 0; i < n; i++) if (slot[i]) slot[i].id = i;
  return slot;
}

// remove unused stuff
Scatter.prototype.destroy = function () {
  this.groups.forEach(destroyGroup);
  this.groups.length = 0;
  if (this.lodElements) {
    this.lodElements.destroy();
    this.lodElements = null;
  }
  this.xyPool.forEach(segs => segs.forEach(seg => seg.buffer.destroy()));
  this.xyPool.clear();
  this.paletteTexture.destroy();
  this.markerTextures.forEach(txt => txt && txt.destroy && txt.destroy());
  return this;
};

var reglScatter2d = createScatter;

// size in bytes of a GPU segment of {x, y} typed positions
Object.defineProperty(createScatter, 'xySegment', {
  get: function () {
    return scatter.xySegment;
  },
  set: function (v) {
    scatter.xySegment = v;
  }
});
function createScatter(regl, options) {
  var scatter$1 = new scatter(regl, options);
  var render = scatter$1.render.bind(scatter$1);

  // expose API
  Object.assign(render, {
    render: render,
    update: scatter$1.update.bind(scatter$1),
    draw: scatter$1.draw.bind(scatter$1),
    lodCount: scatter$1.lodCount.bind(scatter$1),
    drawStride: scatter$1.drawStride.bind(scatter$1),
    drawRange: scatter$1.drawRange.bind(scatter$1),
    destroy: scatter$1.destroy.bind(scatter$1),
    regl: scatter$1.regl,
    gl: scatter$1.gl,
    canvas: scatter$1.gl.canvas,
    groups: scatter$1.groups,
    markers: scatter$1.markerCache,
    palette: scatter$1.palette
  });
  return render;
}

module.exports = reglScatter2d;
