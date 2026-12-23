import fs from "fs";
import os from "os";
import path from "path";
import archiver from "archiver";
import Arguments from "./Arguments";
import AssetOutputNames from "./AssetOutputNames";
import AssetValidator from "./AssetValidator";
import JsonTools from "./JsonTools";
import PackManifest from "./PackManifest";
import { CONTENT_TYPE_PACK_RULES } from "../Data/AssetRequirements";
import type {
    ArtAsset,
    BuildState,
    ManifestState,
    PackReference,
    PackSourceState,
    PackagedFiles,
    ResolvedArgs,
    StageState,
} from "../Types/PackagerTypes";

type Archive = archiver.Archiver;

/**
 * Orchestrates the full packaging pipeline.
 */
export default class Packager {
    static readonly ARCHIVE_COMPRESSION_LEVEL = 0;

    static readonly ARCHIVE_STAT_CONCURRENCY = 32;

    /** Number in the folder name of the first extra world resource pack. The main RP is `RP_<acronym>`, the first extra is `RP2_<acronym>`. */
    static readonly FIRST_EXTRA_RESOURCE_PACK_NUMBER = 2;

    /** Script module that only test code uses. */
    static readonly GAMETEST_MODULE_NAME = "@minecraft/server-gametest";

    /** Matches a beta version of a script module, such as `1.0.0-beta` or `beta`. */
    static readonly BETA_VERSION_PATTERN = /beta/i;

    /** Matches a JavaScript or TypeScript file. */
    static readonly SCRIPT_FILE_PATTERN = /\.[cm]?[jt]s$/i;

    /** Matches the path of a file in a `Tests` folder. The match ends at the first `Tests` folder. */
    static readonly TEST_FOLDER_PATTERN = /^scripts\/(?:.*?\/)?tests(?=\/)/i;

    /** Matches the entry file of the test build, compiled or not. */
    static readonly TEST_ENTRY_PATTERN = /^scripts\/(?:.*\/)?main\.dev\.[cm]?[jt]s$/i;

    static readonly STORED_ARCHIVE_EXTENSION_SET = new Set([
        ".jpeg",
        ".jpg",
        ".mcaddon",
        ".mcpack",
        ".mctemplate",
        ".ogg",
        ".psd",
        ".png",
        ".zip",
    ]);

    cwd: string;

    projectRoot: string;

    /**
     * Creates the packager instance.
     *
     * @param cwd - Current Regolith workspace path.
     * @param projectRoot - Absolute project root path.
     */
    constructor(cwd: string, projectRoot: string) {
        this.cwd = cwd;
        this.projectRoot = projectRoot;
    }

    /**
     * Executes the full packaging workflow.
     *
     * @param rawJson - Raw filter settings JSON.
     *
     * @returns Generated output file paths.
     */
    async run(rawJson: string): Promise<PackagedFiles> {
        const args = Arguments.resolve(rawJson, {
            cwd: this.cwd,
            projectRoot: this.projectRoot,
        });
        const assetErrors = await AssetValidator.validate(args);
        const packErrors = this.collectPackErrors(args);
        let stageState: StageState | null = null;

        if (assetErrors.length > 0 || packErrors.length > 0) {
            throw new Error(this.formatValidationErrors(assetErrors, packErrors));
        }

        try {
            stageState = this.stage(args);
            const buildState = this.createBuildState(stageState.buildTempPath, args);
            const submissionFilePath = await this.createSubmissionZip(stageState, buildState.submissionTempPath, args);

            this.publishBuiltFile(submissionFilePath, buildState.submissionOutputPath);

            const gameFilePath = await this.createGameFile(stageState, buildState.gameTempPath, args);

            this.publishBuiltFile(gameFilePath, buildState.gameOutputPath);

            return {
                gameFilePath: buildState.gameOutputPath,
                submissionFilePath: buildState.submissionOutputPath,
            };
        } finally {
            if (stageState) {
                fs.rmSync(stageState.buildTempPath, { force: true, recursive: true });
            }
        }
    }

    /**
     * Collects missing pack-input errors before staging starts.
     *
     * @param args - Validated packager arguments.
     *
     * @returns Pack validation error messages.
     */
    collectPackErrors(args: ResolvedArgs): string[] {
        const errors: string[] = [];
        const packRules = CONTENT_TYPE_PACK_RULES[args.contentType];

        if (packRules.requiresBehaviorPack && !this.isExistingDirectory(args.packPaths.behaviorPackPath)) {
            errors.push(`[Pack Content] missing required behavior pack folder: ${args.packPaths.behaviorPackPath}`);
        }

        if (packRules.requiresResourcePack && !this.isExistingDirectory(args.packPaths.resourcePackPath)) {
            errors.push(`[Pack Content] missing required resource pack folder: ${args.packPaths.resourcePackPath}`);
        }

        if (packRules.requiresWorldTemplate && !this.isExistingDirectory(args.packPaths.worldPath)) {
            errors.push(`[Pack Content] missing required world template folder: ${args.packPaths.worldPath}`);
        }

        if (packRules.requiresSkinPack && !this.isExistingDirectory(args.packPaths.skinPackPath)) {
            errors.push(`[Pack Content] missing required skin pack folder: ${args.packPaths.skinPackPath}`);
        }

        const packs = [
            { packPath: args.packPaths.behaviorPackPath, packLabel: "behavior pack", isRequired: packRules.requiresBehaviorPack },
            { packPath: args.packPaths.resourcePackPath, packLabel: "resource pack", isRequired: packRules.requiresResourcePack },
            { packPath: args.packPaths.skinPackPath, packLabel: "skin pack", isRequired: packRules.requiresSkinPack },
            { packPath: args.packPaths.worldPath, packLabel: "world template", isRequired: packRules.requiresWorldTemplate },
            { packPath: args.packPaths.standaloneResourcePackPath, packLabel: "standalone resource pack", isRequired: true },
            ...args.packPaths.extraWorldResourcePackPaths.map((packPath) => ({
                packPath,
                packLabel: "extra world resource pack",
                isRequired: true,
            })),
        ];

        for (const { packPath, packLabel, isRequired } of packs) {
            // Regolith always creates the BP and RP folders, so an empty folder of an optional pack is not a pack
            if (!isRequired && this.isEmptyDirectory(packPath)) {
                continue;
            }

            this.collectManifestErrors(errors, packPath, packLabel);
        }

        // Other content types do not package the behavior pack
        if (args.contentType === "addon" || args.contentType === "world") {
            this.collectTestCodeErrors(errors, args.packPaths.behaviorPackPath);
        }

        return errors;
    }

    /**
     * Adds a validation error when an existing pack folder is missing `manifest.json`.
     *
     * @param errors - Mutable validation error list.
     * @param packPath - Candidate pack directory path.
     * @param packLabel - Human-readable pack label.
     */
    collectManifestErrors(errors: string[], packPath: string | null, packLabel: string): void {
        if (!this.isExistingDirectory(packPath)) {
            return;
        }

        const manifestState = this.resolvePackManifestState(packPath as string);

        if (manifestState.status === "exact") {
            return;
        }

        errors.push(`[Pack Content] missing required manifest.json for ${packLabel}: ${manifestState.expectedPath}`);
    }

    /**
     * Adds validation errors for test code and beta script modules in the behavior pack.
     *
     * @param errors - Mutable validation error list.
     * @param behaviorPackPath - Candidate behavior pack directory path.
     */
    collectTestCodeErrors(errors: string[], behaviorPackPath: string): void {
        if (!this.isExistingDirectory(behaviorPackPath)) {
            return;
        }

        const testFolderPathSet = new Set<string>();

        for (const relativePath of this.listFilesRecursive(behaviorPackPath)) {
            const filePath = this.normalizeArchivePath(relativePath);
            const testFolderPath = Packager.TEST_FOLDER_PATTERN.exec(filePath)?.[0];

            if (testFolderPath) {
                testFolderPathSet.add(testFolderPath);
                continue;
            }

            if (Packager.TEST_ENTRY_PATTERN.test(filePath)) {
                errors.push(`[Test Code] the behavior pack contains the entry file of the test build: ${filePath}`);
                continue;
            }

            if (
                Packager.SCRIPT_FILE_PATTERN.test(filePath) &&
                fs.readFileSync(path.resolve(behaviorPackPath, relativePath), "utf8").includes(Packager.GAMETEST_MODULE_NAME)
            ) {
                errors.push(`[Test Code] a script contains "${Packager.GAMETEST_MODULE_NAME}": ${filePath}`);
            }
        }

        for (const testFolderPath of testFolderPathSet) {
            errors.push(`[Test Code] the behavior pack contains a test folder: ${testFolderPath}`);
        }

        const manifestState = this.resolvePackManifestState(behaviorPackPath);

        if (manifestState.status !== "exact") {
            return;
        }

        for (const { name, version } of PackManifest.listScriptModules(JsonTools.loadFile(manifestState.expectedPath))) {
            if (name === Packager.GAMETEST_MODULE_NAME) {
                errors.push(`[Test Code] manifest.json contains the script module "${name}"`);
                continue;
            }

            if (Packager.BETA_VERSION_PATTERN.test(version)) {
                errors.push(`[Test Code] manifest.json contains the script module "${name}" with the beta version "${version}"`);
            }
        }
    }

    /**
     * Creates the archive source state for packaging.
     *
     * @param args - Validated packager arguments.
     *
     * @returns Archive source state used for archive generation.
     */
    stage(args: ResolvedArgs): StageState {
        const buildTempPath = fs.mkdtempSync(path.resolve(os.tmpdir(), "packager-build-"));

        try {
            return {
                behaviorPack: this.createPackSourceState(args.packPaths.behaviorPackPath, args, "behavior_pack"),
                buildTempPath,
                extraWorldResourcePacks: args.packPaths.extraWorldResourcePackPaths
                    .map((packPath) => this.createPackSourceState(packPath, args, "resource_pack"))
                    .filter((packState): packState is PackSourceState => packState !== null),
                resourcePack: this.createPackSourceState(args.packPaths.resourcePackPath, args, "resource_pack"),
                skinPack: this.createPackSourceState(args.packPaths.skinPackPath, args, "skin_pack"),
                standaloneResourcePack: this.createPackSourceState(
                    args.packPaths.standaloneResourcePackPath,
                    args,
                    "standalone_resource_pack"
                ),
                worldTemplate: this.createPackSourceState(args.packPaths.worldPath, args, "world_template"),
            };
        } catch (error) {
            fs.rmSync(buildTempPath, { force: true, recursive: true });
            throw error;
        }
    }

    /**
     * Creates archive source metadata for a pack directory.
     *
     * @param sourcePath - Absolute source directory path.
     * @param args - Validated packager arguments.
     * @param packKind - Pack kind identifier.
     *
     * @returns Pack source metadata.
     */
    createPackSourceState(sourcePath: string | null, args: ResolvedArgs, packKind: string): PackSourceState | null {
        // An empty folder is not a pack. collectPackErrors already rejects an empty folder of a required pack
        if (!this.isExistingDirectory(sourcePath) || this.isEmptyDirectory(sourcePath)) {
            return null;
        }

        const resolvedSourcePath = sourcePath as string;
        const manifestState = this.resolvePackManifestState(resolvedSourcePath);
        const manifestPath = manifestState.expectedPath;
        const hasManifest = manifestState.status === "exact";
        const manifestOptions = {
            contentType: args.contentType,
            contentVersion: args.contentVersion,
            minEngineVersion: args.minEngineVersion,
            packKind,
        };
        const manifestData = hasManifest ? PackManifest.createUpdatedManifestData(manifestPath, manifestOptions) : null;
        const manifestContent = manifestData ? JSON.stringify(manifestData) : null;
        const packReference =
            manifestData && args.contentType === "world" && this.isWorldPackKind(packKind)
                ? PackManifest.createWorldPackReference(manifestData, args.contentVersion, manifestPath)
                : null;

        return {
            filePathList: this.listFilesRecursive(resolvedSourcePath, this.createExcludedPackFilePathSet(args, packKind)),
            manifestContent,
            packReference,
            sourcePath: resolvedSourcePath,
        };
    }

    /**
     * Creates temporary and final archive paths for the build phase.
     *
     * @param buildTempPath - Absolute temporary build output path.
     * @param args - Validated packager arguments.
     *
     * @returns Archive path state.
     */
    createBuildState(buildTempPath: string, args: ResolvedArgs): BuildState {
        const extension = CONTENT_TYPE_PACK_RULES[args.contentType].gameExtension;

        return {
            gameOutputPath: path.resolve(args.buildPath, `${args.archiveContentName}.${extension}`),
            gameTempPath: path.resolve(buildTempPath, `${args.archiveContentName}.${extension}`),
            submissionOutputPath: path.resolve(args.buildPath, `${args.archiveContentName}.zip`),
            submissionTempPath: path.resolve(buildTempPath, `${args.archiveContentName}.zip`),
        };
    }

    /**
     * Creates the submission zip archive.
     *
     * @param stageState - Archive source state.
     * @param outputPath - Absolute submission zip output path.
     * @param args - Validated packager arguments.
     *
     * @returns Absolute submission zip path.
     */
    async createSubmissionZip(stageState: StageState, outputPath: string, args: ResolvedArgs): Promise<string> {
        await this.createArchive(outputPath, async (archive) => {
            if (args.contentType === "addon") {
                this.appendPackDirectory(
                    archive,
                    stageState.behaviorPack,
                    this.joinArchivePath("Content/behavior_packs", `BP_${args.contentAcronym}`)
                );
                this.appendPackDirectory(
                    archive,
                    stageState.resourcePack,
                    this.joinArchivePath("Content/resource_packs", `RP_${args.contentAcronym}`)
                );
            } else if (args.contentType === "world") {
                this.appendPackDirectory(archive, stageState.worldTemplate, "Content/world_template");

                if (stageState.behaviorPack) {
                    this.appendPackDirectory(
                        archive,
                        stageState.behaviorPack,
                        this.joinArchivePath("Content/world_template/behavior_packs", `BP_${args.contentAcronym}`)
                    );
                }

                if (stageState.resourcePack) {
                    this.appendPackDirectory(
                        archive,
                        stageState.resourcePack,
                        args.isStandaloneRp
                            ? this.joinArchivePath("Content/resource_packs", `RP_${args.contentAcronym}`)
                            : this.joinArchivePath("Content/world_template/resource_packs", `RP_${args.contentAcronym}`)
                    );
                }

                this.appendExtraWorldResourcePacks(archive, stageState, args, "Content/world_template/resource_packs");

                if (stageState.standaloneResourcePack) {
                    this.appendPackDirectory(
                        archive,
                        stageState.standaloneResourcePack,
                        this.joinArchivePath("Content/resource_packs", `RP_${args.contentAcronym}`)
                    );
                }

                if (stageState.skinPack) {
                    this.appendPackDirectory(archive, stageState.skinPack, "Content/skin_pack");
                }

                this.appendWorldPackReferenceFiles(archive, stageState, "Content/world_template");
            } else if (args.contentType === "texture_pack") {
                this.appendPackDirectory(
                    archive,
                    stageState.resourcePack,
                    this.joinArchivePath("Content/resource_packs", `RP_${args.contentAcronym}`)
                );
            } else if (args.contentType === "skin_pack") {
                this.appendPackDirectory(archive, stageState.skinPack, "Content/skin_pack");
            }

            await this.appendMarketingArt(archive, args);
            await this.appendStoreArt(archive, args);
        });

        return outputPath;
    }

    /**
     * Creates the in-game package file for the selected content type.
     *
     * @param stageState - Archive source state returned by `stage()`.
     * @param outputPath - Absolute game package output path.
     * @param args - Validated packager arguments.
     *
     * @returns Absolute game package file path.
     */
    async createGameFile(stageState: StageState, outputPath: string, args: ResolvedArgs): Promise<string> {
        await this.createArchive(outputPath, (archive) => {
            if (args.contentType === "addon") {
                this.appendPackDirectory(archive, stageState.behaviorPack, "BP");
                this.appendPackDirectory(archive, stageState.resourcePack, "RP");
                return;
            }

            if (args.contentType === "world") {
                this.appendPackDirectory(archive, stageState.worldTemplate, "");

                if (stageState.behaviorPack) {
                    this.appendPackDirectory(
                        archive,
                        stageState.behaviorPack,
                        this.joinArchivePath("behavior_packs", `BP_${args.contentAcronym}`)
                    );
                }

                if (stageState.resourcePack) {
                    this.appendPackDirectory(
                        archive,
                        stageState.resourcePack,
                        this.joinArchivePath("resource_packs", `RP_${args.contentAcronym}`)
                    );
                }

                this.appendExtraWorldResourcePacks(archive, stageState, args, "resource_packs");
                this.appendWorldPackReferenceFiles(archive, stageState, "");

                return;
            }

            if (args.contentType === "texture_pack") {
                this.appendPackDirectory(archive, stageState.resourcePack, "");
                return;
            }

            this.appendPackDirectory(archive, stageState.skinPack, "");
        });

        return outputPath;
    }

    /**
     * Appends marketing art entries directly from source files.
     *
     * @param archive - Active archive instance.
     * @param args - Validated packager arguments.
     */
    async appendMarketingArt(archive: Archive, args: ResolvedArgs): Promise<void> {
        await this.appendArtAsset(
            archive,
            args.art.marketing.key_art,
            this.joinArchivePath(
                "Marketing Art",
                AssetOutputNames.createMarketingKeyArtName(args.marketingAssetContentName, args.art.marketing.key_art)
            )
        );

        if (Array.isArray(args.art.marketing.screenshots)) {
            for (let index = 0; index < args.art.marketing.screenshots.length; index += 1) {
                await this.appendArtAsset(
                    archive,
                    args.art.marketing.screenshots[index],
                    this.joinArchivePath(
                        "Marketing Art",
                        AssetOutputNames.createMarketingScreenshotName(
                            args.marketingAssetContentName,
                            index,
                            args.art.marketing.screenshots[index]
                        )
                    )
                );
            }
        }

        if (args.art.marketing.partner_art) {
            await this.appendArtAsset(
                archive,
                args.art.marketing.partner_art,
                this.joinArchivePath(
                    "Marketing Art",
                    AssetOutputNames.createMarketingPartnerArtName(args.marketingAssetContentName, args.art.marketing.partner_art)
                )
            );
        }
    }

    /**
     * Appends store art entries directly from source files.
     *
     * @param archive - Active archive instance.
     * @param args - Validated packager arguments.
     */
    async appendStoreArt(archive: Archive, args: ResolvedArgs): Promise<void> {
        await this.appendArtAsset(
            archive,
            args.art.store.key_art,
            this.joinArchivePath("Store Art", AssetOutputNames.createStoreKeyArtName(args.storeAssetContentName))
        );

        if (Array.isArray(args.art.store.screenshots)) {
            for (let index = 0; index < args.art.store.screenshots.length; index += 1) {
                await this.appendArtAsset(
                    archive,
                    args.art.store.screenshots[index],
                    this.joinArchivePath("Store Art", AssetOutputNames.createStoreScreenshotName(args.storeAssetContentName, index))
                );
            }
        }

        if (args.art.store.panorama) {
            await this.appendArtAsset(
                archive,
                args.art.store.panorama,
                this.joinArchivePath("Store Art", AssetOutputNames.createStorePanoramaName(args.storeAssetContentName))
            );
        }

        if (args.art.store.pack_icon) {
            await this.appendArtAsset(
                archive,
                args.art.store.pack_icon,
                this.joinArchivePath("Store Art", AssetOutputNames.createStorePackIconName(args.storeAssetContentName))
            );
        }
    }

    /**
     * Appends a single art asset.
     *
     * @param archive - Active archive instance.
     * @param asset - Asset source metadata.
     * @param archivePath - Archive-relative output path.
     */
    async appendArtAsset(archive: Archive, asset: ArtAsset | undefined, archivePath: string): Promise<void> {
        if (!asset) {
            return;
        }

        archive.file(asset.sourcePath, {
            name: archivePath,
            store: this.shouldStoreArchiveEntry(archivePath),
        } as archiver.ZipEntryData);
    }

    /**
     * Appends a pack directory to an archive, replacing `manifest.json` when needed.
     *
     * @param archive - Active archive instance.
     * @param packState - Pack source metadata.
     * @param archiveRootPath - Archive-relative pack root path.
     */
    appendPackDirectory(archive: Archive, packState: PackSourceState | null, archiveRootPath: string): void {
        if (!packState) {
            return;
        }

        for (const relativePath of packState.filePathList) {
            const normalizedRelativePath = this.normalizeArchivePath(relativePath);
            const destinationPath = this.joinArchivePath(archiveRootPath, normalizedRelativePath);

            if (normalizedRelativePath === "manifest.json" && typeof packState.manifestContent === "string") {
                archive.append(packState.manifestContent, {
                    name: destinationPath,
                });
                continue;
            }

            if (normalizedRelativePath.toLowerCase().endsWith(".json")) {
                archive.append(JSON.stringify(JsonTools.loadFile(path.resolve(packState.sourcePath, relativePath))), {
                    name: destinationPath,
                });
                continue;
            }

            archive.file(path.resolve(packState.sourcePath, relativePath), {
                name: destinationPath,
                store: this.shouldStoreArchiveEntry(destinationPath),
            } as archiver.ZipEntryData);
        }
    }

    /**
     * Appends the extra world resource packs after the main RP.
     *
     * @param archive - Active archive instance.
     * @param stageState - Archive source state.
     * @param args - Validated packager arguments.
     * @param archiveFolderPath - Archive-relative folder that contains the resource packs.
     */
    appendExtraWorldResourcePacks(archive: Archive, stageState: StageState, args: ResolvedArgs, archiveFolderPath: string): void {
        stageState.extraWorldResourcePacks.forEach((packState, index) => {
            const packNumber = Packager.FIRST_EXTRA_RESOURCE_PACK_NUMBER + index;

            this.appendPackDirectory(archive, packState, this.joinArchivePath(archiveFolderPath, `RP${packNumber}_${args.contentAcronym}`));
        });
    }

    /**
     * Appends generated `world_behavior_packs.json` and `world_resource_packs.json` files. The world resource pack list starts with the main
     * RP, then the extra world resource packs in their listed order.
     *
     * @param archive - Active archive instance.
     * @param stageState - Archive source state.
     * @param archiveRootPath - Archive-relative world root path.
     */
    appendWorldPackReferenceFiles(archive: Archive, stageState: StageState, archiveRootPath: string): void {
        this.appendWorldPackReferenceFile(
            archive,
            [stageState.behaviorPack?.packReference ?? null],
            this.joinArchivePath(archiveRootPath, "world_behavior_packs.json")
        );
        this.appendWorldPackReferenceFile(
            archive,
            [stageState.resourcePack, ...stageState.extraWorldResourcePacks].map((packState) => packState?.packReference ?? null),
            this.joinArchivePath(archiveRootPath, "world_resource_packs.json")
        );
    }

    /**
     * Appends one world pack reference file when at least one pack reference exists.
     *
     * @param archive - Active archive instance.
     * @param packReferences - Pack references in priority order. Missing references are skipped.
     * @param archivePath - Archive-relative file path.
     */
    appendWorldPackReferenceFile(archive: Archive, packReferences: (PackReference | null)[], archivePath: string): void {
        const presentReferences = packReferences.filter((packReference) => packReference !== null);

        if (presentReferences.length === 0) {
            return;
        }

        archive.append(JSON.stringify(presentReferences), {
            name: archivePath,
        });
    }

    /**
     * Creates the file-exclusion set for a staged pack directory.
     *
     * @param args - Validated packager arguments.
     * @param packKind - Pack kind identifier.
     *
     * @returns Normalized excluded file paths.
     */
    createExcludedPackFilePathSet(args: ResolvedArgs, packKind: string): Set<string> | null {
        if (args.contentType !== "world" || packKind !== "world_template") {
            return null;
        }

        return new Set(["world_behavior_packs.json", "world_resource_packs.json"]);
    }

    /**
     * Determines whether a pack kind should produce a world pack reference.
     *
     * @param packKind - Pack kind identifier.
     *
     * @returns `true` when the pack kind is a world-linked BP or RP.
     */
    isWorldPackKind(packKind: string): boolean {
        return packKind === "behavior_pack" || packKind === "resource_pack";
    }

    /**
     * Recursively lists all files under a directory.
     *
     * @param rootPath - Absolute source directory path.
     * @param excludePathSet - Normalized relative file paths to skip.
     *
     * @returns Relative file paths.
     */
    listFilesRecursive(rootPath: string, excludePathSet: Set<string> | null = null): string[] {
        const filePathList: string[] = [];
        const directoryStack: string[] = [""];

        while (directoryStack.length > 0) {
            const currentRelativePath = directoryStack.pop() as string;
            const currentAbsolutePath = currentRelativePath ? path.resolve(rootPath, currentRelativePath) : rootPath;
            const entries = fs.readdirSync(currentAbsolutePath, {
                withFileTypes: true,
            });

            for (const entry of entries) {
                const entryRelativePath = currentRelativePath ? path.join(currentRelativePath, entry.name) : entry.name;

                if (entry.isDirectory()) {
                    directoryStack.push(entryRelativePath);
                    continue;
                }

                if (entry.isFile()) {
                    const normalizedEntryRelativePath = this.normalizeArchivePath(entryRelativePath);

                    if (excludePathSet && excludePathSet.has(normalizedEntryRelativePath.toLowerCase())) {
                        continue;
                    }

                    filePathList.push(entryRelativePath);
                }
            }
        }

        return filePathList;
    }

    /**
     * Normalizes an archive path to forward slashes.
     *
     * @param value - Candidate archive path.
     *
     * @returns Normalized archive path.
     */
    normalizeArchivePath(value: string): string {
        return value.replace(/\\/g, "/");
    }

    /**
     * Joins archive-relative path segments.
     *
     * @param segments - Path segments to join.
     *
     * @returns Joined archive path.
     */
    joinArchivePath(...segments: string[]): string {
        const filteredSegments = segments.filter((segment) => typeof segment === "string" && segment !== "");

        if (filteredSegments.length === 0) {
            return "";
        }

        return path.posix.join(...filteredSegments.map((segment) => this.normalizeArchivePath(segment)));
    }

    /**
     * Determines whether an archive entry should be stored without deflate compression.
     *
     * @param archivePath - Archive-relative path.
     *
     * @returns `true` when the file extension is already compressed.
     */
    shouldStoreArchiveEntry(archivePath: string): boolean {
        return Packager.STORED_ARCHIVE_EXTENSION_SET.has(path.extname(archivePath).toLowerCase());
    }

    /**
     * Moves a built temp archive into its final output path.
     *
     * @param sourcePath - Temporary built archive path.
     * @param destinationPath - Final archive destination path.
     */
    publishBuiltFile(sourcePath: string, destinationPath: string): void {
        const replacementPath = this.createTemporarySiblingPath(destinationPath, "replacement");
        let backupPath: string | null;

        try {
            this.moveBuiltFile(sourcePath, replacementPath);

            if (!fs.existsSync(destinationPath)) {
                fs.renameSync(replacementPath, destinationPath);
                return;
            }

            backupPath = this.createTemporarySiblingPath(destinationPath, "backup");

            fs.renameSync(destinationPath, backupPath);

            try {
                fs.renameSync(replacementPath, destinationPath);
            } catch (error) {
                if (!fs.existsSync(destinationPath) && fs.existsSync(backupPath)) {
                    fs.renameSync(backupPath, destinationPath);
                }

                throw error;
            }

            this.cleanupTemporaryArtifact(backupPath);
        } catch (error) {
            fs.rmSync(replacementPath, { force: true });
            throw error;
        }
    }

    /**
     * Moves a built archive to a destination path, handling cross-device moves safely.
     *
     * @param sourcePath - Temporary built archive path.
     * @param destinationPath - Destination path in the output directory.
     */
    moveBuiltFile(sourcePath: string, destinationPath: string): void {
        try {
            fs.renameSync(sourcePath, destinationPath);
        } catch (error) {
            if (!error || (error as NodeJS.ErrnoException).code !== "EXDEV") {
                throw error;
            }

            fs.copyFileSync(sourcePath, destinationPath);
            fs.rmSync(sourcePath, { force: true });
        }
    }

    /**
     * Creates a unique temporary sibling path beside the destination artifact.
     *
     * @param destinationPath - Final artifact path.
     * @param label - Label describing the temporary file role.
     *
     * @returns Unique sibling temp file path.
     */
    createTemporarySiblingPath(destinationPath: string, label: string): string {
        const destinationDirectoryPath = path.dirname(destinationPath);
        const destinationBaseName = path.basename(destinationPath);
        const uniqueToken = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;

        return path.resolve(destinationDirectoryPath, `.${destinationBaseName}.${label}.${uniqueToken}.tmp`);
    }

    /**
     * Removes a temporary artifact without treating cleanup failure as a publish failure.
     *
     * @param filePath - Temporary artifact path.
     */
    cleanupTemporaryArtifact(filePath: string | null): void {
        if (!filePath || !fs.existsSync(filePath)) {
            return;
        }

        try {
            fs.rmSync(filePath, { force: true });
        } catch {
            console.warn(`Could not remove temporary packager artifact: ${filePath}`);
        }
    }

    /**
     * Writes a zip archive using a caller-provided builder callback.
     *
     * @param outputPath - Absolute archive output path.
     * @param archiveBuilder - Callback that populates the archive.
     */
    createArchive(outputPath: string, archiveBuilder: (archive: Archive) => Promise<void> | void): Promise<void> {
        return new Promise((resolve, reject) => {
            const outputStream = fs.createWriteStream(outputPath);
            const archive = archiver("zip", {
                statConcurrency: Packager.ARCHIVE_STAT_CONCURRENCY,
                zlib: {
                    level: Packager.ARCHIVE_COMPRESSION_LEVEL,
                },
            });

            outputStream.on("close", resolve);
            outputStream.on("error", reject);
            archive.on("error", reject);

            archive.pipe(outputStream);
            Promise.resolve()
                .then(() => archiveBuilder(archive))
                .then(() => archive.finalize())
                .catch(reject);
        });
    }

    /**
     * Formats grouped validation errors into a single failure message.
     *
     * @param assetErrors - Asset validation failures.
     * @param packErrors - Pack validation failures.
     *
     * @returns Combined error message.
     */
    formatValidationErrors(assetErrors: string[], packErrors: string[]): string {
        const errors = [...assetErrors, ...packErrors];

        return `${errors.length} packaging validation failure(s):\n${errors.map((entry) => `  ${entry}`).join("\n")}`;
    }

    /**
     * Determines whether a path points to an existing directory.
     *
     * @param directoryPath - Candidate directory path.
     *
     * @returns `true` when the directory exists.
     */
    isExistingDirectory(directoryPath: string | null): boolean {
        if (!directoryPath) {
            return false;
        }

        return fs.existsSync(directoryPath) && fs.statSync(directoryPath).isDirectory();
    }

    /**
     * Determines whether a path points to an existing directory with no entries.
     *
     * @param directoryPath - Candidate directory path.
     *
     * @returns `true` when the directory exists and is empty.
     */
    isEmptyDirectory(directoryPath: string | null): boolean {
        return this.isExistingDirectory(directoryPath) && fs.readdirSync(directoryPath as string).length === 0;
    }

    /**
     * Resolves manifest state for a pack directory, enforcing exact filename casing.
     *
     * @param packPath - Absolute pack directory path.
     *
     * @returns Manifest lookup result.
     */
    resolvePackManifestState(packPath: string): ManifestState {
        const exactManifestPath = path.resolve(packPath, "manifest.json");
        const manifestEntries = fs.readdirSync(packPath, {
            withFileTypes: true,
        });
        const exactManifestEntry = manifestEntries.find((entry) => entry.isFile() && entry.name === "manifest.json");

        if (exactManifestEntry) {
            return {
                actualPath: exactManifestPath,
                expectedPath: exactManifestPath,
                status: "exact",
            };
        }

        const manifestEntry = manifestEntries.find((entry) => entry.isFile() && entry.name.toLowerCase() === "manifest.json");

        if (!manifestEntry) {
            return {
                actualPath: null,
                expectedPath: exactManifestPath,
                status: "missing",
            };
        }

        return {
            actualPath: path.resolve(packPath, manifestEntry.name),
            expectedPath: exactManifestPath,
            status: "case_mismatch",
        };
    }
}
