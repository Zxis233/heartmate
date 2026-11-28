import { copyFile, mkdir, readdir } from "node:fs/promises";

const source = new URL("../node_modules/misans/lib/Normal/", import.meta.url);
const destination = new URL("../public/fonts/misans/", import.meta.url);
await mkdir(destination, { recursive: true });
const files = (await readdir(source)).filter(name =>
  name.startsWith("MiSansVF.") && name.endsWith(".woff2")
);
files.push("MiSansVF.min.css");
await Promise.all(files.map(name =>
  copyFile(new URL(name, source), new URL(name, destination))
));
