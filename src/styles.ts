/**
 * Art styles. Each style steers the art director, every image prompt, what the art check accepts,
 * which texture effects the editor adds, and how the renderer draws captions and motion.
 */
export type CaptionStyle = "manga" | "clean" | "comic" | "anime" | "storybook" | "noir" | "pixel";

export interface ArtStyle {
  id: string;
  label: string;
  /** Shown in the studio. */
  description: string;
  /** Film-medium word used in director prompts ("manga film", "stick-figure animation"). */
  medium: string;
  /** Instructions for the art director. */
  direction: string;
  /** Every image prompt must start with this. */
  lead: string;
  /** Allowed colour modes; the first is the default. */
  colorModes: ("monochrome" | "monochrome+accent" | "color")[];
  /** What the art check must enforce. */
  qaRule: string;
  /** Texture added by the editor. */
  texture: { halftone: boolean; grain: number; paper: boolean; boil: boolean };
  caption: CaptionStyle;
  /** Limited-animation camera (quantised motion) in every renderer. */
  stepped: boolean;
  avoid: string;
}

export const ART_STYLES: Record<string, ArtStyle> = {
  manga: {
    id: "manga",
    label: "Manga",
    description: "Japanese comic art: expressive drawn line work, monochrome ink/screentones or full-colour manga with cel shading.",
    medium: "manga film",
    direction:
      "Every image is MANGA: Japanese comic illustration, expressive faces and manga composition. Choose one coherent substyle: monochrome ink and screentones, delicate shoujo, full-colour manga with cel shading or soft gradients, gritty seinen noir, or cyberpunk. Choose the rendering technique that fits the colour mode and keep it consistent.",
    lead: "manga panel",
    colorModes: ["monochrome", "monochrome+accent", "color"],
    qaRule: "Japanese manga illustration with expressive drawn character designs. Monochrome ink/screentones and full-colour cel-shaded or softly shaded manga are valid; the film specification chooses the actual technique. Do not require screentones or heavy black ink when the film specifies a different manga technique.",
    texture: { halftone: true, grain: 0.16, paper: false, boil: false },
    caption: "manga",
    stepped: false,
    avoid: "photorealism, 3d render, text, speech bubbles, watermark, signature",
  },
  stick: {
    id: "stick",
    label: "Stick figures",
    description: "Simple black stick-figure drawings on white, like popular explainer channels. Very consistent and cheap; great for explainers and funny stories.",
    medium: "stick-figure animation",
    direction:
      "Every image is a SIMPLE STICK-FIGURE DRAWING: round heads, single-line bodies and limbs, minimal facial features (dot eyes, line mouth), thick even black marker lines on a plain white background, very few props drawn as simple outlines. Characters are told apart by ONE simple feature each (a hat, a hair tuft, glasses, a colour scarf). No shading, no screentones, no realistic anatomy.",
    lead: "simple stick figure drawing, thick black marker lines on plain white background",
    colorModes: ["monochrome", "monochrome+accent"],
    qaRule: "Simple stick figures: round heads, single-line limbs, thick black lines on white, no shading or realistic anatomy.",
    texture: { halftone: false, grain: 0, paper: true, boil: true },
    caption: "clean",
    stepped: false,
    avoid: "realistic anatomy, shading, gradients, detailed faces, photorealism, 3d, text, speech bubbles, watermark",
  },
  comic: {
    id: "comic",
    label: "Western comic",
    description: "American comic-book look: bold ink outlines, flat bright colours, dramatic poses, Ben-Day dots.",
    medium: "comic-book film",
    direction:
      "Every image is a WESTERN COMIC BOOK panel: bold black ink outlines, flat saturated colours, Ben-Day dot shading, dynamic superhero-style poses and angles, strong shadows.",
    lead: "western comic book panel, bold ink outlines, flat bright colours",
    colorModes: ["color"],
    qaRule: "Western comic-book illustration; bold graphic forms and comic-book character design. Follow the film's specified outlines, palette and shading technique; Ben-Day dots are optional.",
    texture: { halftone: true, grain: 0.1, paper: false, boil: false },
    caption: "comic",
    stepped: false,
    avoid: "photorealism, 3d render, manga screentones, text, speech bubbles, watermark",
  },
  anime: {
    id: "anime",
    label: "Anime",
    description: "Clean full-colour anime: cel shading, soft lighting, cinematic backgrounds like a TV series.",
    medium: "anime film",
    direction:
      "Every image is a FULL-COLOUR ANIME frame: clean line art, cel shading with two-tone shadows, luminous lighting, detailed painted backgrounds, cinematic framing like a TV anime.",
    lead: "anime screenshot, clean cel shading, vibrant colours",
    colorModes: ["color"],
    qaRule: "Full-colour anime illustration. Follow the film's specified line work, cel shading or softer rendering, palette and backgrounds.",
    texture: { halftone: false, grain: 0.06, paper: false, boil: false },
    caption: "anime",
    stepped: false,
    avoid: "photorealism, 3d render, black and white, screentones, text, speech bubbles, watermark",
  },
  storybook: {
    id: "storybook",
    label: "Storybook watercolour",
    description: "Soft watercolour children's-book illustrations with warm colours and paper texture.",
    medium: "illustrated storybook film",
    direction:
      "Every image is a WATERCOLOUR STORYBOOK illustration: soft washes, gentle pencil outlines, warm palette, visible paper texture, rounded friendly character designs, cosy lighting.",
    lead: "watercolour children's book illustration, soft washes, pencil outlines",
    colorModes: ["color"],
    qaRule: "Watercolour storybook illustration; soft washes and the specified paper, outline and colour treatment. Do not demand ink, cel shading or screentones.",
    texture: { halftone: false, grain: 0.05, paper: true, boil: false },
    caption: "storybook",
    stepped: false,
    avoid: "photorealism, 3d render, harsh black ink, screentones, text, speech bubbles, watermark",
  },
  noir: {
    id: "noir",
    label: "Noir graphic novel",
    description: "Dark graphic-novel look: heavy black shadows, stark contrast, rain and streetlights. Black and white with an optional red accent.",
    medium: "noir graphic novel film",
    direction:
      "Every image is a NOIR GRAPHIC NOVEL panel: stark black and white, huge areas of solid black shadow, hard light from one source, silhouettes, venetian-blind shadows, rain-slick streets, high contrast ink.",
    lead: "noir graphic novel panel, stark black and white, heavy solid black shadows",
    colorModes: ["monochrome", "monochrome+accent"],
    qaRule: "Noir graphic novel with the specified monochrome or selective-accent palette and high-contrast shadow treatment.",
    texture: { halftone: false, grain: 0.24, paper: false, boil: false },
    caption: "noir",
    stepped: false,
    avoid: "photorealism, 3d render, bright colours, soft gradients, text, speech bubbles, watermark",
  },
  pixel: {
    id: "pixel",
    label: "Pixel art",
    description: "Retro 16-bit video-game pixel art with a limited palette. Camera moves in steps like an old game.",
    medium: "pixel-art film",
    direction:
      "Every image is RETRO 16-BIT PIXEL ART: visible square pixels, limited palette, dithering, crisp pixel outlines, sprite-like characters, video-game scene composition.",
    lead: "16-bit pixel art, visible pixels, limited palette, dithering",
    colorModes: ["color"],
    qaRule: "Retro pixel art: deliberate visible pixel grid, crisp sprite-like shapes and the specified limited palette; do not demand conventional drawn line work or realistic anatomy.",
    texture: { halftone: false, grain: 0, paper: false, boil: false },
    caption: "pixel",
    stepped: true,
    avoid: "smooth gradients, photorealism, 3d render, blur, text, speech bubbles, watermark",
  },
  custom: {
    id: "custom",
    label: "Custom",
    description: "Describe your own style in the field below (e.g. 'claymation', 'ukiyo-e woodblock print', '90s cartoon').",
    medium: "illustrated film",
    direction: "Use exactly the art style the producer describes. Keep it consistent for every image.",
    lead: "",
    colorModes: ["color", "monochrome", "monochrome+accent"],
    qaRule: "The producer's custom medium and the film's exact visual specification. Photography, 3D, clay, collage or any other technique is valid if expressly requested; never impose a manga or illustration requirement by default.",
    texture: { halftone: false, grain: 0.08, paper: false, boil: false },
    caption: "clean",
    stepped: false,
    avoid: "text, speech bubbles, watermark, signature",
  },
};

export function getArtStyle(id: string | null | undefined): ArtStyle {
  return ART_STYLES[id ?? "manga"] ?? ART_STYLES.manga!;
}
