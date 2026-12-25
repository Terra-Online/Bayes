import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(scriptDirectory, "..");
const atlosRoot = resolve(process.argv[2] ?? resolve(repositoryRoot, "../Atlos/talos"));
const markerRoot = resolve(atlosRoot, "src/data/marker");
const outputPath = resolve(repositoryRoot, "src/data/imageCoverageManifest.json");
const mapRegions = readJson(resolve(atlosRoot, "src/data/map/region.json"));

const uploadableCategories = new Set(["collection", "archives", "exploration"]);
const categoryOrder = ["collection", "archives", "exploration"];
const categoryNames = {
  collection: "收集物",
  archives: "档案",
  exploration: "探索",
};
const regions = {
  VL: {
    name: "四号谷地",
    subregions: readSubregions("Valley_4"),
  },
  WL: {
    name: "武陵",
    subregions: readSubregions("Wuling"),
  },
};

const markerTypes = readJson(resolve(markerRoot, "type.json"));
const previousDirectory = process.cwd();
process.chdir(atlosRoot);
const { loadEffectiveMarkers } = await import(
  pathToFileURL(resolve(atlosRoot, "scripts/marker-data.mjs")).href
);
const markers = await loadEffectiveMarkers({ typeMap: markerTypes });
process.chdir(previousDirectory);
const markersBySubregion = new Map();
for (const marker of markers) {
  const list = markersBySubregion.get(marker.subregId) ?? [];
  list.push(marker);
  markersBySubregion.set(marker.subregId, list);
}
const translations = readJson(resolve(atlosRoot, "src/locale/data/game/zh-CN.json"));
const typeNames = translations.markerType?.key ?? {};
const typeOrder = new Map(Object.keys(markerTypes).map((key, index) => [key, index]));

const manifestRegions = Object.fromEntries(
  Object.entries(regions).map(([regionKey, region]) => {
    const grouped = new Map();

    for (const subregion of region.subregions) {
      for (const { id: markerId, type: typeKey } of markersBySubregion.get(subregion) ?? []) {
        const category = markerTypes[typeKey]?.category?.sub;
        if (!uploadableCategories.has(category)) {
          continue;
        }

        const groupKey = category === "archives" ? "archives" : typeKey;
        const group = grouped.get(groupKey) ?? {
          key: groupKey,
          name:
            category === "archives"
              ? categoryNames.archives
              : String(typeNames[typeKey] ?? markerTypes[typeKey]?.name ?? typeKey),
          category,
          pointIds: [],
        };
        group.pointIds.push(markerId);
        grouped.set(groupKey, group);
      }
    }

    const types = [...grouped.values()].sort((left, right) => {
      const categoryDelta =
        categoryOrder.indexOf(left.category) - categoryOrder.indexOf(right.category);
      if (categoryDelta !== 0) {
        return categoryDelta;
      }
      if (left.key === "archives") {
        return -1;
      }
      if (right.key === "archives") {
        return 1;
      }
      return (
        (typeOrder.get(left.key) ?? Number.MAX_SAFE_INTEGER) -
        (typeOrder.get(right.key) ?? Number.MAX_SAFE_INTEGER)
      );
    });

    return [
      regionKey,
      {
        name: region.name,
        types,
      },
    ];
  }),
);

const sourceCommit = execFileSync("git", ["-C", atlosRoot, "rev-parse", "HEAD"], {
  encoding: "utf8",
}).trim();
// The moderation report is scoped to VL/WL. Collection statistics follow
// resolveUGCUploadTarget across every region, including event maps.
const collectionGroups = new Map();
const collectionIds = new Set();
const regionBySubregion = new Map();
for (const region of Object.keys(mapRegions)) {
  for (const subregion of readSubregions(region)) {
    if (regionBySubregion.has(subregion)) {
      throw new Error(`Multiple regions for ${subregion}`);
    }
    regionBySubregion.set(subregion, region);
  }
}
for (const { id, type, subregId } of markers) {
  const category = markerTypes[type]?.category?.sub;
  if (!uploadableCategories.has(category)) {
    continue;
  }
  const region = regionBySubregion.get(subregId);
  if (!id || !region || collectionIds.has(id)) {
    throw new Error(`Invalid collection point: ${id}`);
  }
  collectionIds.add(id);
  const kind = category === "archives" ? "archives" : type;
  const key = [subregId, category, kind].join("/");
  const group = collectionGroups.get(key) ?? {
    region,
    subregion: subregId,
    category,
    kind,
    pointIds: [],
  };
  group.pointIds.push(id);
  collectionGroups.set(key, group);
}
if (collectionIds.size === 0) {
  throw new Error("Empty collection catalog");
}
const manifest = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  sourceCommit,
  regions: manifestRegions,
  collectionGroups: [...collectionGroups.keys()].sort().map((key) => {
    const group = collectionGroups.get(key);
    group.pointIds.sort();
    return group;
  }),
};

mkdirSync(dirname(outputPath), { recursive: true });
writeFileSync(outputPath, `${JSON.stringify(manifest)}\n`);

const pointCount = Object.values(manifestRegions).reduce(
  (regionTotal, region) =>
    regionTotal + region.types.reduce((typeTotal, type) => typeTotal + type.pointIds.length, 0),
  0,
);
console.log(`Wrote ${pointCount} uploadable WL/VL points to ${outputPath}`);
console.log(`Included ${collectionIds.size} collection points across all maps at ${sourceCommit}`);

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function readSubregions(regionKey) {
  const subregions = mapRegions[regionKey]?.subregions;
  if (!Array.isArray(subregions) || subregions.length === 0) {
    throw new Error(`Atlos region ${regionKey} has no configured subregions`);
  }
  return subregions;
}
