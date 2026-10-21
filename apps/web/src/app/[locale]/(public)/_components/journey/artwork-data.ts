// Approved Sage contour coordinates stay in the original artwork space.
export const journeyArtwork = {
  "register": {
    "size": [
      1342,
      1172
    ],
    "patch": [
      849,
      266,
      215,
      613
    ],
    "details": [
      {
        "name": "record",
        "path": "M878 286 Q877 280 887 280 L968 280 L1027 331 L1027 444 Q1027 455 1014 455 L886 455 Q873 455 873 443 L873 298 Q873 286 878 286 Z"
      },
      {
        "name": "question",
        "path": "M920 488 H1052 V650 H920 Z"
      },
      {
        "name": "next-step",
        "path": "M878 675 H1030 Q1046 675 1046 691 V837 Q1046 855 1029 855 H879 Q862 855 862 838 V692 Q862 675 878 675 Z"
      }
    ]
  },
  "verify": {
    "size": [
      1536,
      1024
    ],
    "patch": [
      1008,
      184,
      332,
      184
    ],
    "details": [
      {
        "name": "protected-records",
        "path": "M1023 198 H1319 V346 Q1303 343 1280 344 Q1234 345 1198 323 Q1179 308 1162 309 Q1148 309 1134 318 Q1090 347 1046 349 L1022 354 Z"
      }
    ]
  },
  "situation": {
    "size": [
      1536,
      1024
    ],
    "patch": [
      1291,
      216,
      172,
      296
    ],
    "details": [
      {
        "name": "follow-up-question",
        "path": "M1307 236 H1363 V332 H1307 Z"
      },
      {
        "name": "requested-record",
        "path": "M1363 236 H1443 V334 H1363 Z"
      },
      {
        "name": "conditional-request",
        "path": "M1306 394 H1452 V499 H1306 Z"
      }
    ]
  },
  "documents": {
    "size": [
      1536,
      1024
    ],
    "patch": [
      736,
      220,
      350,
      140
    ],
    "details": [
      {
        "name": "upload-path",
        "path": "M1070 289 L1046 244 L1035 255 L1013 247 L974 240 L944 239 L898 244 L855 258 L816 279 L802 289 L771 318 L755 341 L771 345 L775 343 L809 307 L832 290 L863 274 L901 262 L939 257 L973 258 L1004 263 L1026 269 L1016 279 L1017 288 L1070 289 Z"
      }
    ]
  }
} as const;

export type JourneyScene = keyof typeof journeyArtwork;
