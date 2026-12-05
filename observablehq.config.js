import fs from "node:fs";
import path from "node:path";

function humanDataset(sourcePath, fallback) {
  if (!sourcePath) return fallback;
  const stem = path.basename(sourcePath, path.extname(sourcePath));
  if (stem === "manga-forum30-full") return "Yamibo 漫画区帖子全表";
  return stem.replace(/^数据集-跨表-/, "");
}

function scanWorkspaceNav() {
  const runsRoot = path.resolve("runs");
  const reportPages = [];
  const benchPages = [];
  const dynamicPaths = [];

  if (!fs.existsSync(runsRoot)) {
    return { reportPages, benchPages, dynamicPaths };
  }

  const runItems = [];
  for (const entry of fs.readdirSync(runsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === "ui-dist") continue;
    const dir = path.join(runsRoot, entry.name);
    const repPath = path.join(dir, "report.json");
    const benchPath = path.join(dir, "bench-report.json");

    if (fs.existsSync(repPath)) {
      const rep = JSON.parse(fs.readFileSync(repPath, "utf8"));
      let name = humanDataset(rep.sourcePath, entry.name);
      if (entry.name.includes("nonai")) {
        name = `${name}（纯规则基线）`;
      }
      runItems.push({
        slug: entry.name,
        name,
        path: `/runs/${entry.name}`,
      });
      dynamicPaths.push(`/runs/${entry.name}`);
    }

    if (fs.existsSync(benchPath)) {
      const benchName = entry.name.includes("yamibo")
        ? "Yamibo 漫画系列归组评测"
        : `${entry.name} 评测对比`;
      benchPages.push({
        name: benchName,
        path: `/bench/${entry.name}`,
      });
      dynamicPaths.push(`/bench/${entry.name}`);

      for (const sub of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!sub.isDirectory()) continue;
        if (fs.existsSync(path.join(dir, sub.name, "report.json"))) {
          dynamicPaths.push(`/runs/${entry.name}__${sub.name}`);
        }
      }
    }
  }

  const priority = (slug) => {
    if (slug === "yamibo-full") return 1;
    if (slug === "parking-lot") return 2;
    if (slug === "parking-lot-nonai") return 3;
    return 10;
  };
  runItems.sort((a, b) => priority(a.slug) - priority(b.slug) || a.slug.localeCompare(b.slug));
  for (const item of runItems) {
    reportPages.push({ name: item.name, path: item.path });
  }

  return { reportPages, benchPages, dynamicPaths };
}

const { reportPages, benchPages, dynamicPaths } = scanWorkspaceNav();

export default {
  title: "DataClinic 数据体检",
  root: "ui",
  output: "runs/ui-dist",
  style: "style.css",
  toc: false,
  pager: false,
  search: true,
  footer: "",
  head: `<meta name="color-scheme" content="light">`,
  pages: [
    { name: "体检报告", open: true, pages: reportPages },
    { name: "策略评测", open: true, pages: benchPages },
    { name: "口径与规则说明", path: "/guide" },
  ],
  dynamicPaths,
};
