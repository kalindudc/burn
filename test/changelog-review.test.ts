import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

type ChangedFile = { filename: string; previous_filename?: string };

const workflow = new URL("../.github/workflows/changelog-review.yml", import.meta.url);
const marker = "<!-- burn:changelog-review -->";
const params = { owner: "test-owner", repo: "burn", pull_number: 42 };

function setup(filePages: ChangedFile[][], changedFiles = filePages.flat().length) {
  const reviews = [
    { id: 1, state: "CHANGES_REQUESTED", user: { login: "reviewer" }, body: marker },
    { id: 2, state: "CHANGES_REQUESTED", user: { login: "github-actions[bot]" }, body: "Unrelated review" },
    { id: 3, state: "DISMISSED", user: { login: "github-actions[bot]" }, body: marker },
  ];
  const pulls = {
    get: vi.fn(async () => ({ data: { state: "open", changed_files: changedFiles } })),
    listFiles: vi.fn(),
    listReviews: vi.fn(),
    createReview: vi.fn(async ({ body }: { body: string }) => {
      reviews.push({ id: 4, state: "CHANGES_REQUESTED", user: { login: "github-actions[bot]" }, body });
    }),
    dismissReview: vi.fn(async ({ review_id }: { review_id: number }) => {
      reviews.find(({ id }) => id === review_id)!.state = "DISMISSED";
    }),
  };
  const iterator = vi.fn(async function* () {
    for (const data of filePages) yield { data };
  });
  const paginate = Object.assign(vi.fn(async () => reviews), { iterator });

  async function run() {
    const [, script] = readFileSync(workflow, "utf8").split("\n          script: |\n");
    if (!script) throw new Error("Missing github-script step in the changelog review workflow");
    await runInNewContext(`(async () => {\n${script}\n})()`, {
      github: { rest: { pulls }, paginate },
      context: { repo: { owner: params.owner, repo: params.repo }, payload: { pull_request: { number: params.pull_number } } },
    });
  }

  return { run, pulls, paginate };
}

describe("changelog review workflow", () => {
  it("requests changes for a changelog edit on a later page without duplicating the review", async () => {
    const { run, pulls, paginate } = setup([[{ filename: "README.md" }], [{ filename: "CHANGELOG.md" }]]);
    await run();
    await run();

    expect(paginate.iterator).toHaveBeenCalledWith(pulls.listFiles, { ...params, per_page: 100 });
    expect(paginate).toHaveBeenCalledWith(pulls.listReviews, { ...params, per_page: 100 });
    expect(pulls.createReview).toHaveBeenCalledExactlyOnceWith({
      ...params,
      event: "REQUEST_CHANGES",
      body: expect.stringContaining("The repository owner updates it for each new release."),
    });
    expect(pulls.dismissReview).not.toHaveBeenCalled();
  });

  it("notices when the changelog is renamed away from its original path", async () => {
    const { run, pulls } = setup([[{ filename: "notes.md", previous_filename: "CHANGELOG.md" }]]);
    await run();
    expect(pulls.createReview).toHaveBeenCalledOnce();
  });

  it("dismisses only its own active review after the changelog is restored and can flag a new edit", async () => {
    const files = [{ filename: "CHANGELOG.md" }];
    const { run, pulls } = setup([files]);
    await run();

    files[0] = { filename: "README.md" };
    await run();
    await run();
    expect(pulls.dismissReview).toHaveBeenCalledExactlyOnceWith({
      ...params,
      review_id: 4,
      message: "The PR no longer changes CHANGELOG.md.",
    });
    expect(pulls.createReview).toHaveBeenCalledOnce();

    files[0] = { filename: "CHANGELOG.md" };
    await run();
    expect(pulls.createReview).toHaveBeenCalledTimes(2);
  });

  it("leaves a PR that never touched the changelog alone", async () => {
    const { run, pulls } = setup([[{ filename: "docs/CHANGELOG.md" }]]);
    await run();
    expect(pulls.createReview).not.toHaveBeenCalled();
    expect(pulls.dismissReview).not.toHaveBeenCalled();
  });

  it("does not clear a review if GitHub returns an incomplete file list", async () => {
    const files = [{ filename: "CHANGELOG.md" }];
    const { run, pulls } = setup([files], 3001);
    await run();
    files[0] = { filename: "README.md" };
    await expect(run()).rejects.toThrow("GitHub did not return the complete PR diff");
    expect(pulls.dismissReview).not.toHaveBeenCalled();
  });
});
