import { writeFileSync } from "node:fs";
import path from "node:path";

export default class ImageBoundaryInventory {
  onBegin(config, suite) {
    writeFileSync(process.env.PWRAGENT_IMAGE_INVENTORY, JSON.stringify(suite.allTests().map((test) => ({
      id: test.id,
      file: path.relative(config.rootDir, test.location.file).split(path.sep).join("/"),
    }))));
  }
}
