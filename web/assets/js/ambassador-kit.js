/** Posts and images for ambassadors. Every one says the sharer gets paid. */

export const PLACES = [
  ["", "Anywhere"], ["youtube", "YouTube"], ["x", "X"], ["linkedin", "LinkedIn"], ["instagram", "Instagram"],
  ["tiktok", "TikTok"], ["newsletter", "Newsletter"], ["blog", "Blog"], ["podcast", "Podcast"], ["github", "GitHub"], ["talk", "Talk or slides"],
];

/** [id, label, source tag for the link, text]. */
export const WORDS = [
  ["x", "X", "x", (link) => `My coding agent kept filling up on test logs and diffs.

SuperCompress cuts them down to the lines that answer my question, word for word.

5M free tokens a month for your first 30 days: ${link}
(I earn a commission if you sign up)`],
  ["linkedin", "LinkedIn", "linkedin", (link) => `Coding agents spend a lot of their context on things nobody needs to read: passing tests, install logs, unchanged lines in a diff.

I've been using SuperCompress for this. It keeps the original lines that answer the question and drops the rest. It doesn't rewrite anything, so error messages and file paths stay exact.

If you want to try it, my link gives you 5M free tokens a month for your first 30 days, and there's no card needed:
${link}

I'm a SuperCompress ambassador, so I earn a commission if you sign up and later pay.`],
  ["youtube", "YouTube description", "youtube", (link) => `SuperCompress (I earn a commission if you sign up through this link): ${link}
You get 5M free tokens a month for your first 30 days. No card needed.

It shortens long logs, diffs and tool output before your coding agent reads them.`],
  ["script", "Video script", "youtube", (link) => `"Quick thing first: I'm a SuperCompress ambassador, so I earn a commission if you sign up through my link and later pay.

Here's the problem. I ask my agent why one test failed, and it reads the whole log. Thousands of lines, and I needed about ten.

[Show the long log on screen]

SuperCompress cuts it down to the lines that answer the question. They're the original lines, so the error and the file path are exact.

[Show the short version]

You get 5 million free tokens a month for your first 30 days. The link is ${link}, and it's in the description."`],
  ["newsletter", "Newsletter", "newsletter", (link) => `A tool I use: SuperCompress

Long logs and diffs fill up your coding agent's context. SuperCompress keeps the original lines that answer your question and drops the rest. It works with Claude Code, Cursor and Codex.

Use my link for 5M free tokens a month for your first 30 days: ${link}

I earn a commission if you sign up through this link and later pay.`],
  ["limits", "Free limits tool", "x", (link) => `Free thing worth installing if you use Claude Code: SuperCompress shows your 5-hour and weekly limits in the status line. You don't need an account for that part.

${link}
(I'm a SuperCompress ambassador and earn a commission on paid plans)`],
];

export const IDEAS = [
  "Run the same failing test with and without SuperCompress, and show what your agent had to read each time.",
  "Put your Claude Code limits in the status line in under two minutes, on screen.",
  "Show one week of your own numbers: tokens in, tokens saved.",
  "Write up your whole coding agent setup, with this as one step.",
  "Answer a real question from your comments about running out of context.",
];

const B = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
export const bayer = (i, j) => (B[(j % 4) * 4 + (i % 4)] + 0.5) / 16;

const LAYOUT = {
  square: { x: 90, logo: 92, head: [104, 330, 116], sub: [42, 546, 56], box: [700, 140], foot: [34, 906, 50], lines: ["Cut long logs and diffs down to the lines", "that matter. Kept word for word."] },
  wide: { x: 130, logo: 110, head: [150, 400, 164], sub: [48, 680, 62], box: [780, 130], foot: [32, 964, 46], lines: ["Cut long logs and diffs down to the lines that matter.", "Kept word for word."] },
  story: { x: 110, logo: 300, head: [104, 600, 118], sub: [44, 820, 60], box: [1030, 150], foot: [34, 1250, 50], lines: ["Cut long logs and diffs down to", "the lines that matter.", "Kept word for word."] },
};

/** Draw a share image: what the product does, the person's link, and that they're paid. */
export async function drawImage(canvas, link) {
  const L = LAYOUT[canvas.dataset.image], { width: W, height: H } = canvas, x = canvas.getContext("2d");
  const logo = new Image();
  logo.src = "/assets/img/logo-chevrons.png";
  await Promise.all([logo.decode().catch(() => {}), document.fonts.load("400 90px Geist"), document.fonts.load("500 90px Geist")]);
  x.textAlign = "left";
  x.fillStyle = "#f7f5f2";
  x.fillRect(0, 0, W, H);
  // Dithered wash rising from the bottom edge.
  const cell = 5, cols = W / cell, rows = H / cell;
  x.fillStyle = "#0566ff38";
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    const v = (j / rows - 0.62) * 1.5 + 0.12 * Math.sin(i * 0.045) + 0.08 * Math.sin(i * 0.02 + j * 0.05);
    if (v > bayer(i, j)) x.fillRect(i * cell, j * cell, 4, 4);
  }
  const text = (font, color, lines, y, step, spacing = "0px") => {
    x.font = font; x.fillStyle = color; x.letterSpacing = spacing;
    lines.forEach((line, n) => x.fillText(line, L.x, y + n * step));
  };
  if (logo.naturalWidth) x.drawImage(logo, L.x, L.logo, 52, 52);
  x.font = "500 38px Geist"; x.fillStyle = "#000"; x.letterSpacing = "0px";
  x.fillText("SuperCompress", L.x + 70, L.logo + 39);
  text(`400 ${L.head[0]}px Geist`, "#000", ["Your coding agent", "reads too much."], L.head[1], L.head[2], `${-L.head[0] / 42}px`);
  text(`400 ${L.sub[0]}px Geist`, "#4b5567", L.lines, L.sub[1], L.sub[2]);
  const boxW = Math.min(W - L.x * 2, 1000), [boxY, boxH] = L.box;
  x.fillStyle = "#0566ff"; x.letterSpacing = "0px";
  x.beginPath(); x.roundRect(L.x, boxY, boxW, boxH, 20); x.fill();
  let size = 56;
  do { x.font = `500 ${size}px Geist`; size -= 2; } while (x.measureText(link).width > boxW - 80);
  x.fillStyle = "#fff"; x.textAlign = "center";
  x.fillText(link, L.x + boxW / 2, boxY + boxH / 2 + size * 0.36);
  x.textAlign = "left";
  text(`400 ${L.foot[0]}px Geist`, "#0f1729", ["New accounts get 5M free tokens a month for 30 days.", "I earn a commission if you sign up through this."], L.foot[1], L.foot[2]);
}

export function download(name, blob) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
