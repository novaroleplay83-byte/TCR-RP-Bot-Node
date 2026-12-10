import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const formats = { png: "png_pipe", jpg: "jpeg_pipe", webp: "webp_pipe" };

export function mapImageFormat(data) {
  if (data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "png";
  if (data.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) return "jpg";
  if (data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP") return "webp";
  return null;
}

export async function renderMapVideo(frames, binary = process.env.FFMPEG_PATH || "ffmpeg") {
  const directory = await mkdtemp(join(tmpdir(), "tcr-maps-"));
  try {
    const args = ["-hide_banner", "-loglevel", "error", "-nostdin", "-filter_complex_threads", "1"];
    const filters = [];
    for (const [index, frame] of frames.entries()) {
      const file = join(directory, `map-${index}.${frame.format}`);
      await writeFile(file, frame.image);
      args.push("-threads", "1", "-max_pixels", "40000000", "-f", formats[frame.format], "-i", file);
      filters.push(
        `[${index}:v]trim=end_frame=1,scale=1280:720:force_original_aspect_ratio=decrease:force_divisible_by=2,` +
        `pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p,loop=23:1:0,setpts=N/(12*TB)[m${index}]`,
      );
    }
    const inputs = frames.map((_, index) => `[m${index}]`).join("");
    filters.push(`${inputs}concat=n=${frames.length}:v=1:a=0[video]`);
    const output = join(directory, "map-progression.mp4");
    await run(binary, [
      ...args, "-filter_complex", filters.join(";"), "-map", "[video]", "-r", "12", "-c:v", "libx264",
      "-threads", "2", "-preset", "fast", "-maxrate", "1500k", "-bufsize", "1500k", "-movflags", "+faststart", output,
    ], { timeout: 90_000, windowsHide: true });
    return await readFile(output);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
