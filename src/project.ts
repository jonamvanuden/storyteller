import { promises as fs, existsSync } from "node:fs";
import path from "node:path";

/** A production folder: every stage writes its output here so runs are resumable. */
export class Project {
  constructor(public dir: string) {}

  get id() {
    return path.basename(path.resolve(this.dir));
  }

  p(...parts: string[]) {
    return path.join(this.dir, ...parts);
  }

  has(rel: string) {
    return existsSync(this.p(rel));
  }

  async readJson<T>(rel: string): Promise<T> {
    return JSON.parse(await fs.readFile(this.p(rel), "utf8")) as T;
  }

  async writeJson(rel: string, data: unknown) {
    await this.write(rel, JSON.stringify(data, null, 2));
  }

  async write(rel: string, data: string | Buffer) {
    await fs.mkdir(path.dirname(this.p(rel)), { recursive: true });
    await fs.writeFile(this.p(rel), data);
  }

  async readText(rel: string) {
    return fs.readFile(this.p(rel), "utf8");
  }

  /** File names in a project folder ([] if it doesn't exist). */
  async list(rel: string): Promise<string[]> {
    return fs.readdir(this.p(rel)).catch(() => []);
  }

  async remove(rel: string) {
    await fs.rm(this.p(rel), { recursive: true, force: true });
  }

  static async create(dir: string, script: string) {
    const project = new Project(dir);
    await fs.mkdir(dir, { recursive: true });
    await project.write("script.txt", script.trim() + "\n");
    return project;
  }
}
