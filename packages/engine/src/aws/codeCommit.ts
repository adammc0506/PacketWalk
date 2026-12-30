// AWS CodeCommit repositories, with one branch: files, and a commit for every change. A push starts the pipelines that use the repository, so changing a file is in codePipeline.ts.
// API pages are in https://docs.aws.amazon.com/codecommit/latest/APIReference/
// Not simulated: other branches, pull requests, approval rules, Git itself.
import { currentAccountId } from "./accounts";
import { newUuid } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { actorOf } from "./iam";
import { repositoryArn } from "./iamActions";
import { mayDo } from "./serviceRoles";
import type { AwsTopology, Repository, RepositoryCommit, RepositoryFile } from "./topology";

/** The one branch. PacketWalk: a branch can have other names on AWS. */
export const BRANCH = "main";
/** https://docs.aws.amazon.com/codecommit/latest/userguide/limits.html: "Maximum of 6 MB for any individual file when using the CodeCommit console, APIs, or the AWS CLI", and the lengths. Its 5,000 repositories are out of reach. */
export const REPOSITORY_LIMITS = { nameLength: 100, descriptionLength: 1000, pathLength: 4096, pathDepth: 20, fileBytes: 6 * 1024 * 1024 } as const;

export const repositoryByName = (t: AwsTopology, name: string): Repository | undefined => t.repositories.find((r) => r.name === name);
export const noRepository = (name: string) => refuse("RepositoryDoesNotExistException", `The specified repository does not exist: ${name}.`);
/** What whoever acts may do to a repository, or the refusal. */
export const mayUse = (t: AwsTopology, action: string, r: Pick<Repository, "name" | "tags">): AwsError | null => mayDo(t, `codecommit:${action}`, repositoryArn(r.name, currentAccountId(t)), { tags: r.tags });

/** limits.html: "Any combination of letters, numbers, periods, underscores, and dashes between 1 and 100 characters in length. Names are case sensitive. Repository names cannot end in .git". */
function nameProblem(name: string): AwsError | null {
  return new RegExp(`^[A-Za-z0-9._-]{1,${REPOSITORY_LIMITS.nameLength}}$`).test(name) && !name.endsWith(".git") ? null
    : refuse("InvalidRepositoryNameException", "The name of a repository has 1 to 100 letters, digits, periods, underscores and dashes, and doesn't end in .git.").error;
}
/** limits.html, "File paths". Here a path starts without a slash. */
export function pathProblem(path: string): AwsError | null {
  const parts = path.split("/"), bad = !path || path.length > REPOSITORY_LIMITS.pathLength || parts.length - 1 > REPOSITORY_LIMITS.pathDepth || parts.some((x) => !x || x === "." || x === "..") || path.endsWith("\\");
  return bad ? refuse("InvalidPathException", "The specified path is not valid. Give a path such as template.yaml or network/template.yaml: without empty parts, . or .., and at most 20 directories deep.").error : null;
}

const descriptionProblem = (x = ""): AwsError | null => (x.length > REPOSITORY_LIMITS.descriptionLength ? refuse("InvalidRepositoryDescriptionException", "A description is 1,000 characters long at most.").error : null);

/** CreateRepository: API_CreateRepository.html. A new one is empty. */
export function createRepository(t: AwsTopology, input: { name: string; description?: string; /** See `Stack.aside`. */ aside?: boolean }): Result {
  const name = input.name.trim(), description = input.description?.trim(), wrong = nameProblem(name)
    ?? descriptionProblem(description)
    ?? (input.aside ? null : mayUse(t, "CreateRepository", { name, tags: [] }))
    ?? (repositoryByName(t, name) ? refuse("RepositoryNameExistsException", `The specified repository name already exists: ${name}.`).error : null);
  if (wrong) return { error: wrong };
  const r: Repository = { id: newUuid(), tags: [], name, ...(description ? { description } : {}), files: [], commits: [] };
  return { topology: { ...t, repositories: [...t.repositories, r] }, id: r.id, authorized: true };
}

/** UpdateRepositoryName and UpdateRepositoryDescription: API_UpdateRepositoryName.html, "Renames a repository. The repository name must be unique across the calling AWS account". A pipeline names its repository, so it doesn't find a renamed one. */
export function updateRepository(t: AwsTopology, id: string, input: { name: string; description?: string }): Result {
  const r = t.repositories.find((x) => x.id === id), name = input.name.trim(), description = input.description?.trim() || undefined;
  if (!r) return noRepository(id);
  const renamed = name !== r.name, wrong = (renamed ? nameProblem(name) ?? mayUse(t, "UpdateRepositoryName", r) ?? (repositoryByName(t, name) ? refuse("RepositoryNameExistsException", `The specified repository name already exists: ${name}.`).error : null) : null)
    ?? (description !== r.description ? descriptionProblem(description) ?? mayUse(t, "UpdateRepositoryDescription", r) : null);
  if (wrong) return { error: wrong };
  const { description: _was, ...rest } = r;
  return { topology: { ...t, repositories: t.repositories.map((x) => (x.id === id ? { ...rest, name, ...(description ? { description } : {}) } : x)) }, id, authorized: true };
}

/** DeleteRepository: API_DeleteRepository.html. A pipeline that uses it stays, and fails the next time it runs. */
export function deleteRepository(t: AwsTopology, id: string): Result {
  const r = t.repositories.find((x) => x.id === id);
  if (!r) return noRepository(id);
  const no = mayUse(t, "DeleteRepository", r);
  return no ? { error: no } : { topology: { ...t, repositories: t.repositories.filter((x) => x.id !== id) }, authorized: true };
}

/** "CodeCommit defaults to using your IAM user name or a derivation of your console login as the author name": https://docs.aws.amazon.com/codecommit/latest/userguide/how-to-create-file.html */
export const authorOf = (t: AwsTopology): string => actorOf(t)?.identity.name ?? "root";

export interface FileInput { path: string; message?: string; author?: string }
/** PutFile and DeleteFile, one file each: API_PutFile.html, API_DeleteFile.html. `content` undefined: the file goes. */
export function commit(t: AwsTopology, id: string, input: FileInput & { content?: string }): { repository: Repository; topology: AwsTopology } | { error: AwsError } {
  const r = t.repositories.find((x) => x.id === id), { content } = input, path = input.path.trim();
  if (!r) return noRepository(id);
  const was = r.files.find((f) => f.path === path), problem = mayUse(t, content === undefined ? "DeleteFile" : "PutFile", r) ?? pathProblem(path);
  if (problem) return { error: problem };
  if (content === undefined && !was) return refuse("FileDoesNotExistException", `The specified file does not exist: ${path}.`);
  // API_PutFile.html: "Empty files cannot be added to the repository with this API."
  if (content === "") return refuse("FileContentRequiredException", "The file cannot be added because it is empty. Empty files cannot be added to the repository with this API.");
  if (content !== undefined && new TextEncoder().encode(content).length > REPOSITORY_LIMITS.fileBytes) return refuse("FileContentSizeLimitExceededException", "A file can be 6 MB at most.");
  if (was && was.content === content) return refuse("SameFileContentException", "The file was not added or updated because the content of the file is exactly the same as the content of that file in the repository and branch that you specified.");
  if (content !== undefined && r.files.some((f) => f.path.startsWith(`${path}/`))) return refuse("FileNameConflictsWithDirectoryNameException", `The file can't be called ${path}, because the repository has a directory with that name.`);
  if (content !== undefined && r.files.some((f) => path.startsWith(`${f.path}/`))) return refuse("DirectoryNameConflictsWithFileNameException", `${path} can't be added, because a directory in it has the name of a file in the repository.`);
  const commit: RepositoryCommit = {
    // "The full SHA ID of the commit". PacketWalk makes one up.
    id: `${newUuid()}${newUuid()}`.replace(/-/g, "").slice(0, 40),
    message: input.message?.trim() || `${content === undefined ? "Deleted" : was ? "Edited" : "Added"} ${path}`, author: input.author?.trim() || authorOf(t), path,
  };
  const others = r.files.filter((f) => f.path !== path), files: RepositoryFile[] = content === undefined ? others : [...others, { path, content }].sort((a, b) => (a.path < b.path ? -1 : 1));
  const repository = { ...r, files, commits: [commit, ...r.commits] };
  return { repository, topology: { ...t, repositories: t.repositories.map((x) => (x.id === id ? repository : x)) } };
}

export const repositoryProblems = (t: AwsTopology): (AwsError | null)[] => t.repositories.flatMap((r, i) => [nameProblem(r.name), t.repositories.slice(0, i).some((x) => x.name === r.name) ? refuse("RepositoryNameExistsException", `Two repositories are called ${r.name}.`).error : null]);
