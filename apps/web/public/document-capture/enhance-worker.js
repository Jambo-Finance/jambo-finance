// Estimate the paper brightness on a coarse grid, then softly blend
// adjustments between cells. Sharpen only small changes along nearby edges.
function enhance(pixels, width, height) {
  const cellSize = 28;
  const columns = Math.ceil(width / cellSize);
  const rows = Math.ceil(height / cellSize);
  const light = new Uint8Array(width * height);
  const paper = new Uint8Array(columns * rows);

  for (let y = 0; y < height; y += 1) {
    const cellRow = Math.floor(y / cellSize) * columns;
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      const offset = index * 4;
      const luma = (77 * pixels[offset] + 150 * pixels[offset + 1] + 29 * pixels[offset + 2]) >> 8;
      light[index] = luma;
      const cell = cellRow + Math.floor(x / cellSize);
      if (luma > paper[cell]) paper[cell] = luma;
    }
  }

  for (let y = 0; y < height; y += 1) {
    const gridY = Math.max(0, y / cellSize - 0.5);
    const row = Math.floor(gridY);
    const nextRow = Math.min(row + 1, rows - 1);
    const vertical = gridY - row;
    const up = Math.max(0, y - 1) * width;
    const down = Math.min(y + 1, height - 1) * width;
    for (let x = 0; x < width; x += 1) {
      const gridX = Math.max(0, x / cellSize - 0.5);
      const column = Math.floor(gridX);
      const nextColumn = Math.min(column + 1, columns - 1);
      const horizontal = gridX - column;
      const top = paper[row * columns + column] * (1 - horizontal) + paper[row * columns + nextColumn] * horizontal;
      const bottom = paper[nextRow * columns + column] * (1 - horizontal) + paper[nextRow * columns + nextColumn] * horizontal;
      const background = top * (1 - vertical) + bottom * vertical;
      const gain = Math.max(1, Math.min(2, 238 / Math.max(1, background)));
      const index = y * width + x;
      const offset = index * 4;
      const left = y * width + Math.max(0, x - 1);
      const right = y * width + Math.min(x + 1, width - 1);
      const nearby = (light[left] + light[right] + light[up + x] + light[down + x]) / 4;
      const sharpness = Math.max(-8, Math.min(8, (light[index] - nearby) * 0.2));
      pixels[offset] = pixels[offset] * gain + sharpness;
      pixels[offset + 1] = pixels[offset + 1] * gain + sharpness;
      pixels[offset + 2] = pixels[offset + 2] * gain + sharpness;
    }
  }
}

self.onmessage = ({ data: { buffer, width, height } }) => {
  enhance(new Uint8ClampedArray(buffer), width, height);
  self.postMessage(buffer, [buffer]);
};
