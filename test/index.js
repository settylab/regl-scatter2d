'use strict'

const createScatter = require('../index')
const t = require('tape')
const load = require('image-pixels')
const eq = require('image-equal')
const seed = require('seed-random')
const regl = require('regl')({
	gl: require('gl')(200, 200),
	attributes: { preserveDrawingBuffer: true },
	extensions: ['OES_element_index_uint']
})


t('colors/shapes', async t => {
	//create square test sdf image
	let w = 200, h = 200
	let dist = new Array(w * h)
	for (let i = 0; i < w; i++) {
		for (let j = 0; j < h; j++) {
			if (i > j) {
				if (i < h - j) {
					dist[j * w + i] = j / (h / 2)
				}
				else {
					dist[j * w + i] = 1 - (i - w / 2) / (w / 2)
				}
			}
			else {
				if (i < h - j) {
					dist[j * w + i] = i / (w / 2)
				}
				else {
					dist[j * w + i] = 1 - (j - h / 2) / (h / 2)
				}
			}
		}
	}

	var scatter = createScatter(regl)
	scatter.update({
		positions: [0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7],
		size: 12,
		color: ['red', 'green', 'blue', 'black', 'red', 'black', 'red', 'gray'],
		marker: [null, null, null, null, dist, dist, dist, dist],
		range: [-2, -2, 10, 10],
		snap: false
	})
	scatter.draw()

	t.ok(eq(await load('./test/img/mixed-markers-colors.png'), scatter.gl, .05))

	regl.clear({ color: [0, 0, 0, 0] })

	t.end()
})

t('1e6 points', async t => {
	var random = seed('1e6')
	var N = 1e6
	var positions = new Float64Array(2 * N)

	for (var i = 0; i < 2 * N; ++i) {
		positions[i] = random()
	}

	var scatter = createScatter(regl)
	console.time('update')
	scatter.update({
		positions: positions,
		size: 4,
		color: [0, 0, 0, .1],
		range: [-.1, -.1, 1.1, 1.1]
	})
	console.timeEnd('update')
	console.time('draw')
	scatter.draw()
	console.timeEnd('draw')

	t.ok(eq(scatter.gl, await load('./test/img/1e6.png'), .1))
	regl.clear({ color: [0, 0, 0, 0] })

	t.end()
})

t('Color palette interference (#3232)', async t => {
	var passes = require('./3232.json')
	passes[1].color.length = 4
	passes[1].color = new Uint8Array(Array.from(passes[1].color))
	passes[1].borderColor.length = 4
	passes[1].borderColor = new Uint8Array(Array.from(passes[1].borderColor))

	var scatter = createScatter(regl)

	passes[1].range = [0, 0, 300, 300]

	scatter.update(passes)
	scatter.render()
	t.ok(eq(scatter, await load('./test/img/3232.png'), { threshold: .1 }))

	regl.clear({ color: [0, 0, 0, 0] })
	t.end()
})


t('missing points simple', async t => {
	var scatter = createScatter(regl)

	var data = []

	for (let i = 0; i < 20; i++) {
		data.push(+(new Date(i)), 0)
	}

	scatter.update([{
		positions: data,
		size: 4,
		snap: true,
		range: [0, -10, 20, 10]
	}])
	scatter.render()

	t.ok(eq(scatter, await load('./test/img/missing-points-simple.png'), { threshold: .1 }))

	regl.clear({ color: [0, 0, 0, 0] })
	t.end()
})

t('missing points #2334', async t => {
	var scatter = createScatter(regl)

	var data = []

	for (let i = 0; i < 41111; i++) {
		data.push(i, 0)
	}

	scatter.update([{
		positions: data,
		size: 3,
		snap: true,
		range: [0, -10, 50, 10]
	}])
	scatter.render()

	t.ok(eq(scatter, await load('./test/img/missing-points-2334.png'), { threshold: .115 }))

	regl.clear({ color: [0, 0, 0, 0] })
	t.end()
})

t('large values precision M1 mac (plotly/plotly.js Issue #6820)', async t => {
	var N = 1000
	var positions = new Float64Array(2 * N)

	// M1 macs have precision issues with large values near 1e9.
	// -fast-math is causing a re-order of floating point operations and points are placed at the wrong location
	var x_base = 1e9
	// 1e17 is large enough that we're going to have precision issues on any platform.
	var y_base = 1e17 + 555
	for (var i = 0; i < 2 * N; i += 2) {
		positions[i] = x_base + i
		positions[i + 1] = y_base + i
	}

	var scatter = createScatter(regl)
	scatter.update([{
		positions: positions,
	}])
	scatter.render()

	// This is a regression test. To make a new test or update an existing one, you need to generate the expected image.
	// Use this code to save the manually inspected image to become the expected output for the subsequent runs:
	//   const output = require('image-output')
	//   output(scatter.gl, './test/img/filename.png')

	t.ok(eq(scatter.gl, await load('./test/img/large_values_precision_M1_mac.png'), .1))

	regl.clear({ color: [0, 0, 0, 0] })
	t.end()
})

t('level of detail draws: drawRange in parts and drawStride give the pixels of the plain draws', async t => {
	var random = seed('lod')
	var groups = [1000, 501, 250].map((n, g) => {
		var positions = new Float32Array(2 * n)
		for (var i = 0; i < 2 * n; ++i) positions[i] = random()
		return {
			positions: positions,
			size: 6,
			color: [[1, 0, 0, .6], [0, 0, 1, .6], [0, .5, 0, 1]][g],
			range: [-.1, -.1, 1.1, 1.1]
		}
	})
	var read = () => regl.read()
	var same = (a, b) => { for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false; return true }
	var drawn = a => { var n = 0; for (var i = 3; i < a.length; i += 4) if (a[i]) n++; return n }
	var every = (n, k) => { var out = []; for (var i = 0; i < n; i += k) out.push(i); return out }

	var scatter = createScatter(regl)
	scatter.update(groups)

	t.equal(scatter.lodCount(), 1751)
	t.equal(scatter.lodCount([false, true]), 1250)
	t.equal(scatter.lodCount(null, [100]), 851)

	// the full picture in parts of 700 points, cutting inside groups
	regl.clear({ color: [0, 0, 0, 0] })
	scatter.draw()
	var plain = read()
	t.ok(drawn(plain) > 1000, 'the plain draw draws')
	regl.clear({ color: [0, 0, 0, 0] })
	var at = { g: 0, off: 0 }, parts = 1
	while (!scatter.drawRange(at, 700)) parts++
	t.equal(parts, 3)
	t.ok(same(read(), plain), 'drawRange in parts equals draw()')

	// a group left out
	regl.clear({ color: [0, 0, 0, 0] })
	scatter.draw(0, 2)
	var two = read()
	regl.clear({ color: [0, 0, 0, 0] })
	scatter.drawRange({ g: 0, off: 0 }, Infinity, [false, true])
	t.ok(same(read(), two), 'drawRange with a group skipped equals draw() of the others')

	// every 4th point: the plain draw of those elements against drawStride
	regl.clear({ color: [0, 0, 0, 0] })
	scatter.draw(every(1000, 4), every(501, 4), every(250, 4))
	var thin = read()
	t.ok(drawn(thin) < drawn(plain), 'the strided picture is thinner')
	regl.clear({ color: [0, 0, 0, 0] })
	scatter.drawStride(4, null, true)
	t.ok(same(read(), thin), 'drawStride(4, null, true) equals draw() of every 4th element')

	scatter.destroy()

	// a group of alpha 1: drawStride(4) leaves it as it is
	scatter = createScatter(regl)
	scatter.update([groups[2]])
	regl.clear({ color: [0, 0, 0, 0] })
	scatter.draw(every(250, 4))
	var opaque = read()
	regl.clear({ color: [0, 0, 0, 0] })
	scatter.drawStride(4)
	t.ok(drawn(opaque) > 50 && same(read(), opaque), 'drawStride(4) equals draw() of every 4th element for a group of alpha 1')
	scatter.destroy()

	// 16 points of alpha .05 on one place: every 4th point with the opacity of 4 gives the color of all 16
	var n = 16, k = 4, one = new Float32Array(2 * n).fill(.5)
	scatter = createScatter(regl)
	scatter.update([{ positions: one, size: 40, color: [1, 0, 0, .05], range: [0, 0, 1, 1] }])
	var center = () => { var px = regl.read({ x: regl._gl.drawingBufferWidth >> 1, y: regl._gl.drawingBufferHeight >> 1, width: 1, height: 1 }); return px[3] }
	regl.clear({ color: [0, 0, 0, 0] })
	scatter.draw()
	var full = center()
	regl.clear({ color: [0, 0, 0, 0] })
	scatter.drawStride(k)
	var preview = center()
	regl.clear({ color: [0, 0, 0, 0] })
	scatter.drawStride(k, null, true)
	var plainPreview = center()
	t.ok(full > 100 && Math.abs(preview - full) <= 8, 'drawStride(4) of a translucent group is as dense as the full draw: ' + preview + ' against ' + full)
	t.ok(plainPreview < full / 2, 'the plain strided draw is lighter: ' + plainPreview)

	scatter.destroy()
	regl.clear({ color: [0, 0, 0, 0] })
	t.end()
})

t('unsnapped elements render')

t('snapped elements render')

t('multimarker multipass render')

t('too many colors render')

t('palette colors render')

t('single color render')

t('precision')

t('marker size')

t('circle size')

t('multipass rendering')

t('single point')

t('no-boundaries')

t('cluster with external buffer')

t('typed positions: the same pixels as plain arrays, and no second upload', async t => {
	var random = seed('typed')
	var n = 1500, sizes = [1000, 500]
	var X = new Float32Array(n), Y = new Float32Array(n)
	for (var i = 0; i < n; ++i) { X[i] = random(); Y[i] = random() }
	var style = g => ({
		size: 6,
		color: [[1, 0, 0, .6], [0, 0, 1, .6]][g],
		range: [-.1, -.1, 1.1, 1.1]
	})
	// the two groups as plain arrays, as interleaved typed arrays and as views of X and Y
	var from = [0, 1000]
	var interleaved = (g, Type) => {
		var a = new Type(2 * sizes[g])
		for (var i = 0; i < sizes[g]; ++i) { a[2 * i] = X[from[g] + i]; a[2 * i + 1] = Y[from[g] + i] }
		return a
	}
	var plain = [0, 1].map(g => Object.assign({ positions: Array.from(interleaved(g, Float32Array)) }, style(g)))
	var f32 = [0, 1].map(g => Object.assign({ positions: interleaved(g, Float32Array) }, style(g)))
	var f64 = [0, 1].map(g => Object.assign({ positions: interleaved(g, Float64Array) }, style(g)))
	var views = rev => [0, 1].map(g => Object.assign({ positions: {
		x: X.subarray(from[g], from[g] + sizes[g]),
		y: Y.subarray(from[g], from[g] + sizes[g]),
		count: sizes[g],
		rev: rev
	} }, style(g)))

	// bytes of float data that go to the GPU
	var gl = regl._gl, uploaded = 0
	var bufferData = gl.bufferData, bufferSubData = gl.bufferSubData
	gl.bufferData = function (target, data) {
		if (data instanceof Float32Array) uploaded += data.byteLength
		return bufferData.apply(this, arguments)
	}
	gl.bufferSubData = function (target, offset, data) {
		if (data instanceof Float32Array) uploaded += data.byteLength
		return bufferSubData.apply(this, arguments)
	}
	var picture = (scatter, args) => {
		regl.clear({ color: [0, 0, 0, 0] })
		scatter.draw.apply(scatter, args || [])
		return regl.read()
	}
	var same = (a, b) => { for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false; return true }
	var drawn = a => { var k = 0; for (var i = 3; i < a.length; i += 4) if (a[i]) k++; return k }
	var every = (count, k) => { var out = []; for (var i = 0; i < count; i += k) out.push(i); return out }
	var elements = [every(1000, 3), every(500, 3)]

	// plain arrays
	var scatter = createScatter(regl)
	uploaded = 0
	scatter.update(plain)
	t.equal(uploaded, 8 * n, 'plain arrays of float32 values upload no low half')
	var expected = picture(scatter)
	var expectedElements = picture(scatter, elements)
	t.ok(drawn(expected) > 1000, 'the plain draw draws')
	scatter.update([plain[1], plain[0]])
	var expectedReordered = picture(scatter)
	t.notOk(same(expectedReordered, expected), 'the order of the groups shows')
	scatter.destroy()

	// Float32Array: no low half, nothing uploaded when the same arrays come again or in another order
	scatter = createScatter(regl)
	uploaded = 0
	scatter.update(f32)
	t.equal(uploaded, 8 * n, 'a Float32Array uploads 8 bytes a point')
	t.ok(same(picture(scatter), expected), 'Float32Array positions give the same pixels')
	uploaded = 0
	scatter.update(f32)
	scatter.update([f32[1], f32[0]])
	t.equal(uploaded, 0, 'the same arrays, also reordered, upload nothing')
	t.ok(same(picture(scatter), expectedReordered), 'reordered groups give the pixels of reordered plain arrays')
	scatter.destroy()

	// Float64Array of float32 values: no low half either; other doubles keep it
	scatter = createScatter(regl)
	uploaded = 0
	scatter.update(f64)
	t.equal(uploaded, 8 * n, 'float32-exact doubles upload no low half')
	t.ok(same(picture(scatter), expected), 'Float64Array positions give the same pixels')
	uploaded = 0
	scatter.update([{ positions: [0.1, 0.2, 0.3, 0.4] }, null])
	t.equal(uploaded, 32, 'doubles that a float32 cannot hold keep the low half')
	scatter.destroy()

	// {x, y} views of one buffer per axis: one upload per axis, and never again for the same bytes
	scatter = createScatter(regl)
	uploaded = 0
	scatter.update(views())
	t.equal(uploaded, 8 * n, '{x, y} uploads x and y once')
	t.ok(same(picture(scatter), expected), '{x, y} positions give the same pixels')
	t.ok(same(picture(scatter, elements), expectedElements), '{x, y} positions draw elements alike')
	uploaded = 0
	scatter.update(views())
	scatter.update([{ color: 'red' }, { size: 3 }])
	scatter.update(views().reverse())
	t.equal(uploaded, 0, 'new views of the same bytes, a style update and a reorder upload nothing')
	scatter.update(views(2).reverse())
	t.equal(uploaded, 8 * n, 'a new rev uploads again')
	scatter.destroy()

	// small segments: every group is drawn in pieces
	var segment = createScatter.xySegment
	createScatter.xySegment = 1024
	scatter = createScatter(regl)
	uploaded = 0
	scatter.update(views())
	t.equal(uploaded, 8 * n, 'segments upload every byte once')
	t.ok(same(picture(scatter), expected), 'pieces give the same pixels')
	t.ok(same(picture(scatter, elements), expectedElements), 'pieces draw elements alike')
	scatter.destroy()
	createScatter.xySegment = segment

	gl.bufferData = bufferData
	gl.bufferSubData = bufferSubData
	regl.clear({ color: [0, 0, 0, 0] })
	t.end()
})
