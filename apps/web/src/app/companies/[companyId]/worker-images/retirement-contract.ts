export type CompanyWorkerImageCatalogInput =
  | { kind: "source"; name: string; repository: string }
  | { kind: "version"; sourceId: string; tag: string; digest: string }
  | { kind: "version-status"; versionId: string; status: "active" | "disabled" };
