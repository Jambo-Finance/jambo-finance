export type BronzeTheme = "light" | "dark";

type BronzeGreeting = {
  phrase: string;
  language: "en" | "sw";
  opticalBaselineRatio: number;
  inkLeft: number;
  inkRight: number;
  ascent: number;
  descent: number;
};

// Selected Finger Paint 400: offline alpha centroids at 100px and ink bounds at
// 26px. Keep these application data local; the excluded review is provenance.
export const bronzeGreetings: readonly BronzeGreeting[] = [
  { phrase: "How’s your day?", language: "en", opticalBaselineRatio: -.272077122396, inkLeft: -1.56, inkRight: 218.39990234375, ascent: 20.487998962402344, descent: 9.802000045776367 },
  { phrase: "Unaendeleaje?", language: "sw", opticalBaselineRatio: -.305841011004, inkLeft: -1.43, inkRight: 192.919921875, ascent: 22.802000045776367, descent: 7.8000030517578125 },
  { phrase: "Hope you’re well", language: "en", opticalBaselineRatio: -.288975136054, inkLeft: -1.56, inkRight: 220.03790283203125, ascent: 21.345998764038086, descent: 9.802000045776367 },
  { phrase: "Habari yako?", language: "sw", opticalBaselineRatio: -.295263791471, inkLeft: -1.56, inkRight: 174.32992553710938, ascent: 24.23200035095215, descent: 9.802000045776367 },
  { phrase: "How’s it going?", language: "en", opticalBaselineRatio: -.295706554017, inkLeft: -1.56, inkRight: 202.33192443847656, ascent: 22.334001541137695, descent: 8.788003921508789 },
  { phrase: "Kila la heri!", language: "sw", opticalBaselineRatio: -.3381833351, inkLeft: -1.56, inkRight: 155.32391357421875, ascent: 23.68600082397461, descent: 2.782001495361328 },
  { phrase: "Glad you’re here", language: "en", opticalBaselineRatio: -.310163019718, inkLeft: -1.04, inkRight: 220.94789123535156, ascent: 23.68600082397461, descent: 9.802001953125 },
  { phrase: "Tuko pamoja", language: "sw", opticalBaselineRatio: -.297372788668, inkLeft: 0, inkRight: 177.39794921875, ascent: 24.23200035095215, descent: 8.346002578735352 },
  { phrase: "Nice to see you", language: "en", opticalBaselineRatio: -.295823067167, inkLeft: -1.56, inkRight: 207.24591064453125, ascent: 22.334001541137695, descent: 9.802000045776367 },
  { phrase: "Karibu sana", language: "sw", opticalBaselineRatio: -.29972555867, inkLeft: -1.56, inkRight: 164.55393981933594, ascent: 22.334001541137695, descent: 2.782001495361328 },
  { phrase: "All the best!", language: "en", opticalBaselineRatio: -.344926875624, inkLeft: -.52, inkRight: 167.07589721679688, ascent: 23.68600082397461, descent: 1.8720016479492188 },
  { phrase: "Mambo, rafiki", language: "sw", opticalBaselineRatio: -.338947431181, inkLeft: -.65, inkRight: 192.55592346191406, ascent: 24.23200035095215, descent: 5.590000152587891 },
];

export const bronzeReferenceWidth = 290.09463722397476;
const bronzeSourceFactor = bronzeReferenceWidth / 1254;
const bronzeMeasuredFontSize = 26;
const bronzePaintPadding = 2;

// Physical inner faces exclude the raised border. Source measurements have
// +/-4px edge uncertainty; the paint stays inset from these conservative faces.
export const bronzeFaces = {
  light: { left: 161, top: 247, width: 965, height: 110 },
  dark: { left: 161, top: 247, width: 965, height: 110 },
} as const;

export function getBronzePaintFrame(theme: BronzeTheme) {
  const face = bronzeFaces[theme];
  const width = face.width * bronzeSourceFactor;
  const height = face.height * bronzeSourceFactor;
  const maxWidth = Math.max(...bronzeGreetings.map(word => word.inkLeft + word.inkRight));
  const maxExtent = Math.max(...bronzeGreetings.map(word => {
    const optical = word.opticalBaselineRatio * bronzeMeasuredFontSize;
    return Math.max(word.ascent + optical, word.descent - optical);
  }));
  const fontSize = bronzeMeasuredFontSize * Math.min(
    1,
    (width - bronzePaintPadding * 2) / maxWidth,
    (height / 2 - bronzePaintPadding) / maxExtent,
  );
  return { width, height, fontSize };
}

export const bronzePaintFrames = {
  light: getBronzePaintFrame("light"),
  dark: getBronzePaintFrame("dark"),
};

export function getBronzeWordPosition(theme: BronzeTheme, index: number) {
  const { width, height, fontSize } = bronzePaintFrames[theme];
  const word = bronzeGreetings[index];
  const scale = fontSize / bronzeMeasuredFontSize;
  return {
    x: (width - (word.inkLeft + word.inkRight) * scale) / 2 + word.inkLeft * scale,
    y: height / 2 - word.opticalBaselineRatio * fontSize,
    fontSize,
  };
}

export function getBronzeRevealPath(theme: BronzeTheme) {
  const { width, height } = bronzePaintFrames[theme];
  const edge = width + 24;
  const bristles = [0, 1.4, .6, 2.4, 1, 1.8, .4, 0];
  let path = `M-4,-4 H${edge} `;
  for (let lane = 1; lane <= 7; lane++) {
    path += `L${edge - bristles[lane]},${-4 + (height + 8) * lane / 7} `;
  }
  return `${path}H-4Z`;
}
