import * as THREE from "three";

// The game, the swatches and the light's coverage pass all sample the same textile tiles.

export function createTextiles(renderer) {
  function tile(size) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;

    return canvas.getContext("2d");
  }

  function texture(ctx) {
    const map = new THREE.CanvasTexture(ctx.canvas);

    map.wrapS = map.wrapT = THREE.RepeatWrapping;

    map.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());

    return map;
  }

  function stroke(ctx, path, color, width) {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.stroke(path);
  }

  function net(ctx, size, step, width, coarse) {
    for (const slope of [-1, 1]) {
      const lines = new Path2D();

      for (let k = -size * 2; k <= size * 2; k += step) {
        lines.moveTo(k, 0);
        lines.lineTo(k + slope * size, size);
      }

      stroke(ctx, lines, coarse ? "#b6b6b6" : "#6b6b6b", width);

      stroke(ctx, lines, coarse ? "#ffffff" : "#a1a1a1", width * 0.45);
    }
  }

  function fishnet() {
    const ctx = tile(256);
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, 256, 256);

    net(ctx, 256, 256, 18, true);

    // Locked junctions and twisted pairs keep each opening legible at high zoom.

    for (const [x, y] of [
      [0, 0],
      [256, 0],
      [128, 128],
      [0, 256],
      [256, 256],
    ]) {
      ctx.fillStyle = "#e8e8e8";
      ctx.beginPath();
      ctx.ellipse(x, y, 10, 16, -0.26, 0, Math.PI * 2);
      ctx.fill();
    }

    return texture(ctx);
  }

  function lace() {
    const ctx = tile(512);
    ctx.fillStyle = "#040404";
    ctx.fillRect(0, 0, 512, 512);

    net(ctx, 512, 32, 1.65, false);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    function leaf(x, y, rotation, scale) {
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(rotation);
      ctx.scale(scale, scale);

      const p = new Path2D("M0 0 C-21 -9 -23 -34 -8 -69 C12 -48 19 -19 0 0Z");

      ctx.fillStyle = "#a2a2a2";
      ctx.fill(p);
      stroke(ctx, p, "#e8e8e8", 3.2);

      stroke(ctx, new Path2D("M0 -2 Q0 -36 -8 -65"), "#ededed", 2.5);

      for (let i = 1; i <= 6; i++) {
        const y = -7 * i,
          w = Math.sin((Math.PI * (i + 0.3)) / 8) * 11;

        stroke(
          ctx,
          new Path2D(
            "M" +
              (-w - 2) +
              " " +
              (y - 10) +
              " L-2 " +
              y +
              " L" +
              (w - 2) +
              " " +
              (y - 10),
          ),
          "#d3d3d3",
          1.8,
        );
      }

      ctx.restore();
    }

    function blossom(x, y, scale, turn) {
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(turn);
      ctx.scale(scale, scale);

      for (let i = 0; i < 5; i++) {
        ctx.rotate((2 * Math.PI) / 5);

        const p = new Path2D(
          "M-4 -6 C-19 -13 -26 -28 -16 -39 C-10 -45 -3 -44 0 -40 C8 -47 19 -43 21 -33 C23 -22 11 -12 4 -6 Q0 -12 -4 -6Z",
        );

        ctx.fillStyle = "#999";
        ctx.fill(p);
        stroke(ctx, p, "#f4f4f4", 4.1);

        for (let j = -2; j <= 2; j++) {
          const t = j * 3.1;

          stroke(
            ctx,
            new Path2D(
              "M" + t + " -13 Q" + t * 2.2 + " -24 " + t * 2.25 + " -34",
            ),
            "#d8d8d8",
            1.8,
          );
        }
      }

      ctx.fillStyle = "#f1f1f1";
      ctx.beginPath();
      ctx.arc(0, 0, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // Offset sprays interlock across every tile edge. The two repeats have different blossoms.

    for (let row = -1; row <= 1; row++)
      for (let col = -1; col <= 1; col++) {
        ctx.save();
        ctx.translate(col * 512, row * 512);

        for (let strand = 0; strand < 2; strand++) {
          ctx.save();
          ctx.translate(strand * 256, strand * 256);

          // One periodic 512-high centreline (including tangent at both joins).

          const vine = new Path2D(
            "M104 0 C38 80 48 158 120 230 S174 430 104 512",
          );

          stroke(ctx, vine, "#b3b3b3", 6);
          stroke(ctx, vine, "#f1f1f1", 2.4);

          const branch = new Path2D(
            "M71 125 Q106 103 130 84 M131 245 Q95 235 76 209 M147 394 Q181 380 200 349",
          );

          stroke(ctx, branch, "#d5d5d5", 4);

          leaf(75, 135, -0.8, 0.79);
          leaf(112, 101, 0.8, 0.86);

          leaf(134, 250, 0.92, 0.75);
          leaf(146, 386, -0.76, 0.84);

          leaf(184, 367, 0.52, 0.65);

          blossom(137, 79, strand ? 0.75 : 0.9, 0.34);
          blossom(73, 204, 0.57, -0.12);
          blossom(201, 344, 0.64, 0.63);

          ctx.restore();
        }

        ctx.restore();
      }

    return texture(ctx);
  }

  function tartan(colors) {
    // A symmetrical warp sett is crossed by the same weft, in a two-over/two-under twill.

    const ctx = tile(256),
      pixels = ctx.createImageData(256, 256);

    const half = [
      [31, 0],
      [10, 1],
      [4, 0],
      [3, 3],
      [5, 1],
      [2, 2],
      [6, 1],
      [9, 0],
      [50, 2],
      [3, 3],
      [5, 2],
    ];

    const warp = half.flatMap(([count, dye]) => Array(count).fill(colors[dye]));

    const sett = warp.concat(warp.slice().reverse());

    for (let y = 0; y < 256; y++)
      for (let x = 0; x < 256; x++) {
        const over = ((x + y) & 7) < 4 ? 0.71 : 0.29,
          a = sett[x],
          b = sett[y],
          i = 4 * (y * 256 + x);

        const nap = ((x & 1) - (y & 1)) * 0.9;

        for (let c = 0; c < 3; c++)
          pixels.data[i + c] = a[c] * over + b[c] * (1 - over) + nap;

        pixels.data[i + 3] = 255;
      }

    ctx.putImageData(pixels, 0, 0);
    return texture(ctx);
  }

  // A tile measured in fabric space. RGB encodes yarn tone, pile height

  // and raised fibre tips. All three channels share the same mip chain.

  function brushedWool() {
    const size = 512,
      ctx = tile(size),
      ground = ctx.createImageData(size, size);

    const tau = Math.PI * 2;

    let seed = 13259;

    function random() {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    }

    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const u = x / size,
          v = y / size,
          i = (y * size + x) * 4;

        const warp = 64 * u + 0.13 * Math.sin(tau * (4 * v + 2 * u)),
          weft = 64 * v + 0.15 * Math.sin(tau * (3 * u - v));

        const over = ((Math.floor(warp) + Math.floor(weft)) & 3) < 2;

        const crown = -Math.cos(tau * (over ? warp : weft)),
          mottle = Math.sin(tau * (3 * u - 2 * v) + Math.sin(tau * 4 * v));

        ground.data[i] = 105 + 12 * crown + 6 * mottle + 13 * random();

        ground.data[i + 1] = 93 + 21 * crown;
        ground.data[i + 3] = 255;
      }

    ctx.putImageData(ground, 0, 0);
    ctx.lineCap = "round";

    for (let n = 0; n < 17500; n++) {
      const x = random() * size,
        y = random() * size;

      const swirl =
        0.45 * Math.sin((tau * (2 * x + y)) / size) +
        0.35 * Math.sin((tau * (x - 3 * y)) / size);

      const angle = -1.12 + swirl + (random() - 0.5) * 2.4;

      const proud = n >= 16250,
        length = 2 + random() ** 2 * (proud ? 20 : 12);

      const dx = Math.cos(angle) * length,
        dy = Math.sin(angle) * length,
        bend = (random() - 0.5) * 0.7;

      const value = Math.round(49 + 158 * random()),
        height = Math.round(112 + 117 * random());

      ctx.strokeStyle =
        "rgb(" +
        value +
        "," +
        height +
        "," +
        (proud ? Math.round(145 + 110 * random()) : 0) +
        ")";

      ctx.lineWidth = 0.55 + random() * (proud ? 1.05 : 1.4);

      // Duplicate only fibres crossing a tile boundary, including their curved tips.

      const xs = [0],
        ys = [0],
        margin = length + 2;

      if (x < margin) xs.push(size);
      else if (x > size - margin) xs.push(-size);

      if (y < margin) ys.push(size);
      else if (y > size - margin) ys.push(-size);

      ctx.beginPath();

      for (const ox of xs)
        for (const oy of ys) {
          const a = x + ox,
            b = y + oy;
          ctx.moveTo(a, b);

          ctx.quadraticCurveTo(
            a + dx * 0.55 - dy * bend,
            b + dy * 0.55 + dx * bend,
            a + dx,
            b + dy,
          );
        }

      ctx.stroke();
    }

    return texture(ctx);
  }

  return {
    brushedWool: brushedWool(),

    stockings: [
      { name: "墨黑", ivory: 0 },
      { name: "珍珠白", ivory: 1 },

      { name: "黑色细网格", ivory: 0, map: fishnet(), repeat: [38, 52] },

      { name: "白色蕾丝提花", ivory: 1, map: lace(), repeat: [5, 10] },
    ],

    skirts: [
      { name: "墨黑双线百褶短裙", short: "墨黑双线" },

      {
        name: "灰蓝格纹百褶短裙",
        short: "灰蓝格纹",
        map: tartan([
          [117, 137, 154],
          [54, 74, 96],
          [85, 103, 125],
          [205, 206, 190],
        ]),
      },

      {
        name: "红黑格纹百褶短裙",
        short: "红黑格纹",
        map: tartan([
          [147, 48, 53],
          [71, 42, 50],
          [40, 38, 47],
          [193, 141, 116],
        ]),
      },

      { name: "白色短裙", short: "白色短裙" },
    ],
  };
}
