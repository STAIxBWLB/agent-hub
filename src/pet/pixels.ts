/** Self-contained glyph pixels for the shared literal frame data; browser injection needs no font/image decoder. */
// used-by: test/pet-dashboard.test.ts
export function petPixels(frame: readonly string[]): { width: number; height: number; pixels: [number, number][] } {
  const font: Record<string, string[]> = {
    O:["01110","10001","10001","10001","10001","10001","01110"],
    o:["00000","00000","01110","10001","10001","01110","00000"],
    X:["10001","10001","01010","00100","01010","10001","10001"],
    S:["01111","10000","10000","01110","00001","00001","11110"],
    T:["11111","00100","00100","00100","00100","00100","00100"],
    A:["01110","10001","10001","11111","10001","10001","10001"],
    I:["11111","00100","00100","00100","00100","00100","11111"],
    ">": ["10000","01000","00100","00010","00100","01000","10000"],
    "<": ["00001","00010","00100","01000","00100","00010","00001"],
    "^": ["00100","01010","10001"],
    "~": ["00000","01001","10110"],
    "/": ["00001","00001","00010","00100","01000","10000","10000"],
    "\\": ["10000","10000","01000","00100","00010","00001","00001"],
    "-": ["00000","00000","00000","11111"],
    "'": ["00100","00100"],
  };
  const pixels: [number, number][] = [];
  for (const [row, text] of frame.entries()) for (const [column, glyph] of [...text].entries()) {
    for (let y=0;y<8;y++) for (let x=0;x<5;x++) {
      const on = glyph === "█" || glyph === "▀" && y<4 || glyph === "▄" && y>=4 || glyph === "▟" && (y>=4 || x>=2) || glyph === "▙" && (y>=4 || x<3) || font[glyph]?.[y]?.[x] === "1";
      if (on) pixels.push([column*5+x,row*8+y]);
    }
  }
  return { width: Math.max(0,...frame.map(row=>[...row].length))*5, height: frame.length*8, pixels };
}
