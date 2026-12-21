/**
 * Hono application for the single-SQLite, library-scoped Bunkobank API.
 */

import { constants } from "node:fs";
import { access, readFile, realpath, stat, unlink } from "node:fs/promises";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve
} from "node:path";
import { fileURLToPath } from "node:url";

import {
  getDefaultStateDir,
  loadConfig,
  resolveStatePaths,
  saveConfig,
  type AppConfig
} from "@bunkobank/config";
import {
  apiErrorResponseSchema,
  backgroundJobListResponseSchema,
  backgroundJobSchema,
  bookDetailSchema,
  bookListQuerySchema,
  bookListResponseSchema,
  collectionBookCreateRequestSchema,
  collectionBookOrderRequestSchema,
  collectionCreateRequestSchema,
  collectionDetailSchema,
  collectionListResponseSchema,
  collectionSchema,
  collectionUpdateRequestSchema,
  healthResponseSchema,
  initialSetupRequestSchema,
  libraryCreateRequestSchema,
  libraryImportResponseSchema,
  libraryListResponseSchema,
  libraryPreferenceSchema,
  librarySchema,
  libraryUnlockRequestSchema,
  libraryUpdateRequestSchema,
  networkSettingsSchema,
  scanFailureListQuerySchema,
  scanFailureListResponseSchema,
  setupStatusSchema,
  thumbnailSettingsSchema,
  updateBookMetadataRequestSchema,
  updateBookProgressRequestSchema,
  updateLibraryPreferenceRequestSchema,
  updateNetworkSettingsRequestSchema,
  updateThumbnailSettingsRequestSchema,
  type ApiErrorCode
} from "@bunkobank/contracts";
import {
  addBookToCollection,
  archiveBook,
  cancelJob,
  closeDatabase,
  createCollection,
  createJob,
  createLibrary,
  deleteLibrary,
  deleteCollection,
  findCollectionDetail,
  findBookDetail,
  findBookPage,
  findBookThumbnail,
  findJob,
  findLibrary,
  getLibraryPreference,
  listBookSummaryPage,
  listCollections,
  listJobs,
  listLibraries,
  listScanFailures,
  markInterruptedJobsFailed,
  openBunkobankDatabase,
  removeBookFromCollection,
  reorderCollectionBooks,
  restoreBook,
  setLibraryPreference,
  updateBookMetadata,
  updateCollection,
  updateLibrary,
  updateReadingProgress,
  type BunkobankDatabase,
  type BunkobankDomainError,
  type CollectionRecord,
  type JobRecord,
  type LibraryRecord,
  type ScanFailureRecord
} from "@bunkobank/db";
import {
  readArchiveImageEntry,
  readPackedArchiveImageEntry,
  renderEpubPageImage
} from "@bunkobank/format-adapters";
import { zValidator } from "@hono/zod-validator";
import { getConnInfo } from "@hono/node-server/conninfo";
import { serveStatic } from "@hono/node-server/serve-static";
import { isAPIError } from "better-auth/api";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";

import { getAuth, runAuthMigrations } from "./auth.js";
import {
  readInitializationState,
  type InitializationState
} from "./initialization.js";
import {
  createBunkobankJobQueue,
  type BunkobankJobQueue
} from "./job-queue.js";
import { runLibraryScanJob } from "./library-scan-jobs.js";
import { isLoopbackAddress } from "./loopback.js";
import { getBunkobankClientOrigins } from "./origins.js";
import { renderPdfPageImageInChildProcess } from "./pdf-process.js";
import { createBufferResponse, createFileResponse } from "./byte-range.js";
import { createEncryptedLibraryKeyring } from "./encrypted-library-keyring.js";
import {
  createEncryptedSourceResponse,
  importEncryptedBook,
  withDecryptedSource,
  withUploadedBook
} from "./encrypted-library-files.js";

type Auth = ReturnType<typeof getAuth>;

interface AppVariables {
  user: Auth["$Infer"]["Session"]["user"] | null;
  session: Auth["$Infer"]["Session"]["session"] | null;
}

export interface AppOptions {
  configPath?: string;
  stateDir?: string;
  jobQueue?: BunkobankJobQueue;
  publicDir?: string;
  readRemoteAddress?: (context: Context) => string | undefined;
}

/**
 * Creates the Bunkobank Hono application.
 */
export const createApp = (options: AppOptions = {}) => {
  const stateDir = resolve(options.stateDir ?? getDefaultStateDir());
  const paths = resolveStatePaths(stateDir);
  const readConfig = (): AppConfig => loadConfig(options.configPath);
  const writeConfig = (config: AppConfig): AppConfig =>
    saveConfig(config, options.configPath);
  const initialConfig = readConfig();
  const auth = getAuth({
    databasePath: paths.databasePath,
    host: initialConfig.host,
    port: initialConfig.port
  });
  const app = new Hono<{ Variables: AppVariables }>();
  const encryptedKeyring = createEncryptedLibraryKeyring(
    join(paths.cacheDir, "encrypted-library-keys")
  );
  const serializeLibrary = (library: LibraryRecord) =>
    toLibraryResponse(library, encryptedKeyring.isUnlocked(library.id));
  const jobQueue = options.jobQueue ?? createBunkobankJobQueue();
  const publicDir = options.publicDir ?? getDefaultPublicDir();
  const readRemoteAddress =
    options.readRemoteAddress ??
    ((context: Context): string | undefined =>
      getConnInfo(context).remote.address);
  const runInitialSetupExclusive = createExclusiveRunner();
  let readyPromise: Promise<void> | null = null;

  /**
   * Applies auth and domain migrations once before serving database requests.
   */
  const ensureReady = async (): Promise<void> => {
    readyPromise ??= (async () => {
      await runAuthMigrations(auth);
      const database = openBunkobankDatabase(paths.databasePath);

      try {
        markInterruptedJobsFailed(database);
      } finally {
        closeDatabase(database);
      }
    })();

    const attempt = readyPromise;

    try {
      await attempt;
    } catch (error) {
      if (readyPromise === attempt) {
        readyPromise = null;
      }

      throw error;
    }
  };

  /**
   * Reads initialization state from the shared database.
   */
  const readState = (): InitializationState =>
    readInitializationState(paths.databasePath);

  /**
   * Opens the shared database for one bounded operation.
   */
  const withDatabase = async <Value>(
    callback: (database: BunkobankDatabase) => Value | Promise<Value>
  ): Promise<Value> => {
    await ensureReady();
    const database = openBunkobankDatabase(paths.databasePath);

    try {
      return await callback(database);
    } finally {
      closeDatabase(database);
    }
  };

  app.onError((error, c) => {
    console.error(error);
    return c.json(
      createApiError("INTERNAL_ERROR", "Internal server error."),
      500
    );
  });

  app.use(
    "/api/*",
    cors({
      origin: getBunkobankClientOrigins(),
      allowHeaders: ["Content-Type", "Authorization", "Range", "If-Range"],
      allowMethods: ["GET", "HEAD", "POST", "PATCH", "DELETE", "OPTIONS"],
      exposeHeaders: [
        "Accept-Ranges",
        "Content-Disposition",
        "Content-Length",
        "Content-Range",
        "ETag",
        "Last-Modified"
      ],
      credentials: true
    })
  );

  app.use("/api/*", async (c, next) => {
    if (readState().status === "unavailable") {
      return c.json(
        createApiError("DATA_UNAVAILABLE", "Bunkobank data is unavailable."),
        503
      );
    }

    try {
      await ensureReady();
    } catch {
      return c.json(
        createApiError("DATA_UNAVAILABLE", "Bunkobank data is unavailable."),
        503
      );
    }

    if (isPublicApiRoute(c.req.path)) {
      await next();
      return;
    }

    const state = readState();

    if (state.status === "unavailable") {
      return c.json(
        createApiError("DATA_UNAVAILABLE", "Bunkobank data is unavailable."),
        503
      );
    }

    if (state.status === "uninitialized") {
      return c.json(
        createApiError("SETUP_REQUIRED", "Setup is required."),
        409
      );
    }

    const authenticated = await auth.api.getSession({
      headers: c.req.raw.headers
    });
    c.set("user", authenticated?.user ?? null);
    c.set("session", authenticated?.session ?? null);

    if (!authenticated?.user || !authenticated.session) {
      return c.json(
        createApiError("UNAUTHORIZED", "Authentication required."),
        401
      );
    }

    await next();
  });

  app.get("/api/health", (c) =>
    c.json(
      healthResponseSchema.parse({
        ok: true,
        service: "bunkobank-server"
      })
    )
  );

  app.get("/api/setup/status", (c) => {
    const state = readState();

    if (state.status === "unavailable") {
      return c.json(
        createApiError("DATA_UNAVAILABLE", "Bunkobank data is unavailable."),
        503
      );
    }

    return c.json(
      setupStatusSchema.parse({
        setupComplete: state.status === "initialized"
      })
    );
  });

  app.post(
    "/api/setup/initial-user",
    async (c, next) => {
      let remoteAddress: string | undefined;

      try {
        remoteAddress = readRemoteAddress(c);
      } catch {
        remoteAddress = undefined;
      }

      if (!isLoopbackAddress(remoteAddress)) {
        return c.json(
          createApiError(
            "SETUP_LOCAL_ONLY",
            "Initial setup is available only from this device."
          ),
          403
        );
      }

      await next();
    },
    zValidator("json", initialSetupRequestSchema, (result, c) =>
      result.success
        ? undefined
        : c.json(
            createApiError(
              "INVALID_SETUP_INPUT",
              "Initial setup input is invalid."
            ),
            400
          )
    ),
    async (c) =>
      runInitialSetupExclusive(async () => {
        if (readState().status === "initialized") {
          return c.json(
            createApiError("ALREADY_INITIALIZED", "Setup is already complete."),
            409
          );
        }

        const body = c.req.valid("json");

        try {
          await auth.api.signUpEmail({
            body: {
              email: `${body.username}@bunkobank.local`,
              name: body.username,
              username: body.username,
              password: body.password
            },
            headers: c.req.raw.headers
          });
        } catch (error) {
          if (readState().status === "initialized") {
            return c.json(
              createApiError(
                "ALREADY_INITIALIZED",
                "Setup is already complete."
              ),
              409
            );
          }

          if (isAPIError(error)) {
            return c.json(
              createApiError(
                "INVALID_SETUP_INPUT",
                "Initial setup input is invalid."
              ),
              400
            );
          }

          throw error;
        }

        if (readState().status !== "initialized") {
          throw new Error(
            "Initial user creation did not initialize Bunkobank."
          );
        }

        return c.json(setupStatusSchema.parse({ setupComplete: true }), 201);
      })
  );

  app.on(["GET", "POST"], "/api/auth/get-session", async (c) => {
    if (readState().status !== "initialized") {
      return c.json(null);
    }

    return auth.handler(c.req.raw);
  });

  app.on(["GET", "POST"], "/api/auth/*", async (c) => {
    if (readState().status !== "initialized") {
      return c.json(
        createApiError("SETUP_REQUIRED", "Setup is required."),
        409
      );
    }

    if (isAuthSignUpRoute(c.req.path)) {
      return c.json(
        createApiError("SIGN_UP_DISABLED", "Account creation is disabled."),
        403
      );
    }

    return auth.handler(c.req.raw);
  });

  app.get("/api/settings/network", (c) => {
    const config = readConfig();
    return c.json(
      networkSettingsSchema.parse({
        host: config.host,
        port: config.port,
        restartRequired: false
      })
    );
  });

  app.patch(
    "/api/settings/network",
    zValidator("json", updateNetworkSettingsRequestSchema, invalidInputHook),
    (c) => {
      const current = readConfig();
      const body = c.req.valid("json");
      const changed = current.host !== body.host || current.port !== body.port;
      const saved = writeConfig({ ...current, ...body });

      return c.json(
        networkSettingsSchema.parse({
          host: saved.host,
          port: saved.port,
          restartRequired: changed
        })
      );
    }
  );

  app.get("/api/settings/thumbnails", (c) =>
    c.json(thumbnailSettingsSchema.parse(readConfig().thumbnails))
  );

  app.patch(
    "/api/settings/thumbnails",
    zValidator("json", updateThumbnailSettingsRequestSchema, invalidInputHook),
    (c) => {
      const saved = writeConfig({
        ...readConfig(),
        thumbnails: c.req.valid("json")
      });
      return c.json(thumbnailSettingsSchema.parse(saved.thumbnails));
    }
  );

  app.get("/api/libraries", async (c) =>
    c.json(
      libraryListResponseSchema.parse({
        libraries: (await withDatabase(listLibraries)).map(serializeLibrary)
      })
    )
  );

  app.post(
    "/api/libraries",
    zValidator("json", libraryCreateRequestSchema, invalidInputHook),
    async (c) => {
      const body = c.req.valid("json");
      const validatedRoot = await validateLibraryRoot(
        body.rootPath,
        body.kind === "encrypted"
      );

      if (!validatedRoot) {
        return c.json(
          createApiError(
            "INVALID_LIBRARY_PATH",
            body.kind === "encrypted"
              ? "Encrypted library path must be an existing readable and writable directory."
              : "Library path must be an existing readable directory."
          ),
          400
        );
      }

      try {
        const library = await withDatabase((database) =>
          createLibrary(database, {
            name: body.name,
            kind: body.kind,
            rootPath: validatedRoot.rootPath,
            canonicalRootPath: validatedRoot.canonicalRootPath
          })
        );

        if (body.kind === "encrypted") {
          try {
            await encryptedKeyring.initialize(library, body.password);
          } catch {
            encryptedKeyring.lock(library.id);
            await withDatabase((database) =>
              deleteLibrary(database, library.id)
            );
            return c.json(
              createApiError(
                "IMPORT_FAILED",
                "Encrypted library could not be initialized."
              ),
              500
            );
          }
        }

        return c.json(librarySchema.parse(serializeLibrary(library)), 201);
      } catch (error) {
        return handleLibraryDomainError(c, error);
      }
    }
  );

  app.get("/api/libraries/:libraryId", async (c) => {
    const library = await withDatabase((database) =>
      findLibrary(database, c.req.param("libraryId"))
    );
    return library
      ? c.json(librarySchema.parse(serializeLibrary(library)))
      : c.json(createApiError("NOT_FOUND", "Library not found."), 404);
  });

  app.post(
    "/api/libraries/:libraryId/unlock",
    zValidator("json", libraryUnlockRequestSchema, invalidInputHook),
    async (c) => {
      const library = await withDatabase((database) =>
        findLibrary(database, c.req.param("libraryId"))
      );

      if (!library) {
        return c.json(createApiError("NOT_FOUND", "Library not found."), 404);
      }

      if (library.kind !== "encrypted") {
        return c.json(
          createApiError(
            "LIBRARY_NOT_ENCRYPTED",
            "This library does not use encryption."
          ),
          409
        );
      }

      try {
        await encryptedKeyring.unlock(library, c.req.valid("json").password);
        return c.json(librarySchema.parse(serializeLibrary(library)));
      } catch (error) {
        if (isBec1AuthenticationFailure(error)) {
          return c.json(
            createApiError(
              "INVALID_LIBRARY_PASSWORD",
              "The library password is incorrect."
            ),
            403
          );
        }

        throw error;
      }
    }
  );

  app.post("/api/libraries/:libraryId/lock", async (c) => {
    const library = await withDatabase((database) =>
      findLibrary(database, c.req.param("libraryId"))
    );

    if (!library) {
      return c.json(createApiError("NOT_FOUND", "Library not found."), 404);
    }

    if (library.kind !== "encrypted") {
      return c.json(
        createApiError(
          "LIBRARY_NOT_ENCRYPTED",
          "This library does not use encryption."
        ),
        409
      );
    }

    encryptedKeyring.lock(library.id);
    return c.json(librarySchema.parse(serializeLibrary(library)));
  });

  app.patch(
    "/api/libraries/:libraryId",
    zValidator("json", libraryUpdateRequestSchema, invalidInputHook),
    async (c) => {
      const body = c.req.valid("json");
      const current = await withDatabase((database) =>
        findLibrary(database, c.req.param("libraryId"))
      );

      if (!current) {
        return c.json(createApiError("NOT_FOUND", "Library not found."), 404);
      }

      if (current.kind === "encrypted" && body.rootPath !== undefined) {
        return c.json(
          createApiError(
            "INVALID_INPUT",
            "The storage location of an encrypted library cannot be changed."
          ),
          400
        );
      }

      let validatedRoot:
        { rootPath: string; canonicalRootPath: string } | undefined;

      if (body.rootPath !== undefined) {
        validatedRoot = (await validateLibraryRoot(body.rootPath)) ?? undefined;

        if (!validatedRoot) {
          return c.json(
            createApiError(
              "INVALID_LIBRARY_PATH",
              "Library path must be an existing readable directory."
            ),
            400
          );
        }
      }

      try {
        const result = await withDatabase((database) =>
          updateLibrary(database, c.req.param("libraryId"), {
            name: body.name,
            rootPath: validatedRoot?.rootPath,
            canonicalRootPath: validatedRoot?.canonicalRootPath
          })
        );

        if (!result) {
          return c.json(createApiError("NOT_FOUND", "Library not found."), 404);
        }

        if ("status" in result) {
          return c.json(
            createApiError("LIBRARY_BUSY", "Library has an active job."),
            409
          );
        }

        return c.json(librarySchema.parse(serializeLibrary(result)));
      } catch (error) {
        return handleLibraryDomainError(c, error);
      }
    }
  );

  app.delete("/api/libraries/:libraryId", async (c) => {
    const result = await withDatabase((database) =>
      deleteLibrary(database, c.req.param("libraryId"))
    );

    if (result.status === "not-found") {
      return c.json(createApiError("NOT_FOUND", "Library not found."), 404);
    }

    if (result.status === "busy") {
      return c.json(
        createApiError("LIBRARY_BUSY", "Library has an active job."),
        409
      );
    }

    await Promise.all(
      result.thumbnailPaths.map((path) =>
        unlinkCentralThumbnail(path, paths.thumbnailDir)
      )
    );
    encryptedKeyring.lock(c.req.param("libraryId"));
    return c.body(null, 204);
  });

  app.post("/api/libraries/:libraryId/books/import", async (c) => {
    const library = await withDatabase((database) =>
      findLibrary(database, c.req.param("libraryId"))
    );

    if (!library) {
      return c.json(createApiError("NOT_FOUND", "Library not found."), 404);
    }

    if (library.kind !== "encrypted") {
      return c.json(
        createApiError(
          "LIBRARY_NOT_ENCRYPTED",
          "Books can be imported only into encrypted libraries."
        ),
        409
      );
    }

    const encryptor = encryptedKeyring.get(library.id);

    if (!encryptor) {
      return c.json(
        createApiError(
          "LIBRARY_LOCKED",
          "Unlock this library before importing."
        ),
        423
      );
    }

    const source = c.req.raw.body;
    const originalName = c.req.query("filename") ?? "";

    if (!source || !originalName.trim()) {
      return c.json(
        createApiError(
          "INVALID_INPUT",
          "An uploaded book and filename are required."
        ),
        400
      );
    }

    try {
      const book = await withUploadedBook(
        {
          body: source,
          originalName,
          cacheDir: join(paths.cacheDir, "encrypted-library-imports"),
          signal: c.req.raw.signal
        },
        (sourcePath, normalizedName) =>
          withDatabase((database) =>
            importEncryptedBook({
              database,
              library,
              encryptor,
              sourcePath,
              originalName: normalizedName,
              thumbnailDir: paths.thumbnailDir,
              thumbnailsEnabled: readConfig().thumbnails.enabled,
              signal: c.req.raw.signal
            })
          )
      );

      if (!book) {
        throw new Error("Encrypted book persistence did not return a book.");
      }

      return c.json(libraryImportResponseSchema.parse({ book }), 201);
    } catch (error) {
      const code = getErrorCode(error);

      if (code === "INVALID_INPUT") {
        return c.json(
          createApiError("INVALID_INPUT", "The uploaded filename is invalid."),
          400
        );
      }

      if (code === "UNSUPPORTED_BOOK_FORMAT") {
        return c.json(
          createApiError(
            "UNSUPPORTED_BOOK_FORMAT",
            "Only ZIP, CBZ, PDF, EPUB, RAR, CBR, and 7z files can be imported."
          ),
          415
        );
      }

      console.error(error);
      return c.json(
        createApiError("IMPORT_FAILED", "The book could not be imported."),
        500
      );
    }
  });

  app.get("/api/users/me/library-preference", async (c) =>
    c.json(
      libraryPreferenceSchema.parse({
        libraryId: await withDatabase((database) =>
          getLibraryPreference(database, requireUserId(c))
        )
      })
    )
  );

  app.patch(
    "/api/users/me/library-preference",
    zValidator("json", updateLibraryPreferenceRequestSchema, invalidInputHook),
    async (c) => {
      const { libraryId } = c.req.valid("json");

      if (
        libraryId &&
        !(await withDatabase((database) => findLibrary(database, libraryId)))
      ) {
        return c.json(createApiError("NOT_FOUND", "Library not found."), 404);
      }

      return c.json(
        libraryPreferenceSchema.parse({
          libraryId: await withDatabase((database) =>
            setLibraryPreference(database, requireUserId(c), libraryId)
          )
        })
      );
    }
  );

  app.get("/api/libraries/:libraryId/collections", async (c) => {
    const result = await withScopedLibrary(
      c,
      withDatabase,
      (database, library) => ({
        collections: listCollections(
          database,
          requireUserId(c),
          library.id
        ).map(toCollectionResponse)
      })
    );

    return result instanceof Response
      ? result
      : c.json(collectionListResponseSchema.parse(result));
  });

  app.post(
    "/api/libraries/:libraryId/collections",
    zValidator("json", collectionCreateRequestSchema, invalidInputHook),
    async (c) => {
      try {
        const result = await withScopedLibrary(
          c,
          withDatabase,
          (database, library) =>
            createCollection(
              database,
              requireUserId(c),
              library.id,
              c.req.valid("json").name
            )
        );

        return result instanceof Response
          ? result
          : c.json(collectionSchema.parse(toCollectionResponse(result)), 201);
      } catch (error) {
        return handleCollectionDomainError(c, error);
      }
    }
  );

  app.get("/api/libraries/:libraryId/collections/:collectionId", async (c) => {
    const collection = await withDatabase((database) =>
      findCollectionDetail(
        database,
        requireUserId(c),
        c.req.param("libraryId"),
        c.req.param("collectionId")
      )
    );

    return collection
      ? c.json(
          collectionDetailSchema.parse({
            ...toCollectionResponse(collection),
            books: collection.books
          })
        )
      : c.json(createApiError("NOT_FOUND", "Collection not found."), 404);
  });

  app.patch(
    "/api/libraries/:libraryId/collections/:collectionId",
    zValidator("json", collectionUpdateRequestSchema, invalidInputHook),
    async (c) => {
      try {
        const collection = await withDatabase((database) =>
          updateCollection(
            database,
            requireUserId(c),
            c.req.param("libraryId"),
            c.req.param("collectionId"),
            c.req.valid("json").name
          )
        );

        return collection
          ? c.json(collectionSchema.parse(toCollectionResponse(collection)))
          : c.json(createApiError("NOT_FOUND", "Collection not found."), 404);
      } catch (error) {
        return handleCollectionDomainError(c, error);
      }
    }
  );

  app.delete(
    "/api/libraries/:libraryId/collections/:collectionId",
    async (c) => {
      const deleted = await withDatabase((database) =>
        deleteCollection(
          database,
          requireUserId(c),
          c.req.param("libraryId"),
          c.req.param("collectionId")
        )
      );

      return deleted
        ? c.body(null, 204)
        : c.json(createApiError("NOT_FOUND", "Collection not found."), 404);
    }
  );

  app.post(
    "/api/libraries/:libraryId/collections/:collectionId/books",
    zValidator("json", collectionBookCreateRequestSchema, invalidInputHook),
    async (c) => {
      const libraryId = c.req.param("libraryId");
      const collectionId = c.req.param("collectionId");
      const result = await withDatabase((database) =>
        addBookToCollection(
          database,
          requireUserId(c),
          libraryId,
          collectionId,
          c.req.valid("json").bookId
        )
      );

      if (result === "not-found") {
        return c.json(
          createApiError("NOT_FOUND", "Collection not found."),
          404
        );
      }

      if (result === "book-unavailable") {
        return c.json(
          createApiError(
            "INVALID_INPUT",
            "The book is unavailable or belongs to another library."
          ),
          409
        );
      }

      const collection = await withDatabase((database) =>
        findCollectionDetail(
          database,
          requireUserId(c),
          libraryId,
          collectionId
        )
      );
      return c.json(
        collectionDetailSchema.parse({
          ...toCollectionResponse(collection as CollectionRecord),
          books: collection?.books ?? []
        }),
        result === "added" ? 201 : 200
      );
    }
  );

  app.delete(
    "/api/libraries/:libraryId/collections/:collectionId/books/:bookId",
    async (c) => {
      const removed = await withDatabase((database) =>
        removeBookFromCollection(
          database,
          requireUserId(c),
          c.req.param("libraryId"),
          c.req.param("collectionId"),
          c.req.param("bookId")
        )
      );

      return removed
        ? c.body(null, 204)
        : c.json(
            createApiError("NOT_FOUND", "Collection book not found."),
            404
          );
    }
  );

  app.patch(
    "/api/libraries/:libraryId/collections/:collectionId/books/order",
    zValidator("json", collectionBookOrderRequestSchema, invalidInputHook),
    async (c) => {
      const result = await withDatabase((database) =>
        reorderCollectionBooks(
          database,
          requireUserId(c),
          c.req.param("libraryId"),
          c.req.param("collectionId"),
          c.req.valid("json").bookIds
        )
      );

      if (result === "not-found") {
        return c.json(
          createApiError("NOT_FOUND", "Collection not found."),
          404
        );
      }

      if (result === "order-mismatch") {
        return c.json(
          createApiError(
            "INVALID_INPUT",
            "Collection members changed before the order was saved."
          ),
          409
        );
      }

      const collection = await withDatabase((database) =>
        findCollectionDetail(
          database,
          requireUserId(c),
          c.req.param("libraryId"),
          c.req.param("collectionId")
        )
      );
      return c.json(
        collectionDetailSchema.parse({
          ...toCollectionResponse(collection as CollectionRecord),
          books: collection?.books ?? []
        })
      );
    }
  );

  app.get("/api/libraries/:libraryId/books/archived", async (c) => {
    const query = bookListQuerySchema.safeParse(c.req.query());

    if (!query.success) {
      return c.json(
        createApiError("INVALID_INPUT", "Book pagination is invalid."),
        400
      );
    }

    const result = await withScopedLibrary(
      c,
      withDatabase,
      (database, library) =>
        listBookSummaryPage(database, library.id, {
          archived: true,
          offset: query.data.offset,
          limit: query.data.limit,
          userId: requireUserId(c),
          sort: query.data.sort,
          order: query.data.order
        })
    );

    return result instanceof Response
      ? result
      : c.json(bookListResponseSchema.parse(result));
  });

  app.get("/api/libraries/:libraryId/books", async (c) => {
    const query = bookListQuerySchema.safeParse(c.req.query());

    if (!query.success) {
      return c.json(
        createApiError("INVALID_INPUT", "Book filters are invalid."),
        400
      );
    }

    const result = await withScopedLibrary(
      c,
      withDatabase,
      (database, library) =>
        listBookSummaryPage(database, library.id, {
          query: query.data.q,
          readingStatus: query.data.readingStatus,
          bookStatus: query.data.bookStatus,
          offset: query.data.offset,
          limit: query.data.limit,
          userId: requireUserId(c),
          sort: query.data.sort,
          order: query.data.order
        })
    );

    return result instanceof Response
      ? result
      : c.json(bookListResponseSchema.parse(result));
  });

  app.get("/api/libraries/:libraryId/books/:bookId", async (c) => {
    const book = await withDatabase((database) =>
      findBookDetail(
        database,
        c.req.param("libraryId"),
        c.req.param("bookId"),
        requireUserId(c)
      )
    );
    return book
      ? c.json(bookDetailSchema.parse(book))
      : c.json(createApiError("NOT_FOUND", "Book not found."), 404);
  });

  app.patch(
    "/api/libraries/:libraryId/books/:bookId/metadata",
    zValidator("json", updateBookMetadataRequestSchema, invalidInputHook),
    async (c) => {
      const book = await withDatabase((database) =>
        updateBookMetadata(
          database,
          c.req.param("libraryId"),
          c.req.param("bookId"),
          c.req.valid("json")
        )
      );
      return book
        ? c.json(bookDetailSchema.parse(book))
        : c.json(createApiError("NOT_FOUND", "Book not found."), 404);
    }
  );

  app.patch(
    "/api/libraries/:libraryId/books/:bookId/progress",
    zValidator("json", updateBookProgressRequestSchema, invalidInputHook),
    async (c) => {
      const book = await withDatabase((database) =>
        updateReadingProgress(
          database,
          requireUserId(c),
          c.req.param("libraryId"),
          c.req.param("bookId"),
          c.req.valid("json").currentPage
        )
      );
      return book
        ? c.json(bookDetailSchema.parse(book))
        : c.json(createApiError("NOT_FOUND", "Book not found."), 404);
    }
  );

  app.post("/api/libraries/:libraryId/books/:bookId/archive", async (c) => {
    const book = await withDatabase((database) =>
      archiveBook(database, c.req.param("libraryId"), c.req.param("bookId"))
    );
    return book
      ? c.json(bookDetailSchema.parse(book))
      : c.json(createApiError("NOT_FOUND", "Book not found."), 404);
  });

  app.post("/api/libraries/:libraryId/books/:bookId/restore", async (c) => {
    const book = await withDatabase((database) =>
      restoreBook(database, c.req.param("libraryId"), c.req.param("bookId"))
    );
    return book
      ? c.json(bookDetailSchema.parse(book))
      : c.json(createApiError("NOT_FOUND", "Book not found."), 404);
  });

  app.on(
    ["GET", "HEAD"],
    "/api/libraries/:libraryId/books/:bookId/source",
    async (c) => {
      const source = await withDatabase((database) => {
        const library = findLibrary(database, c.req.param("libraryId"));
        const book = findBookDetail(
          database,
          c.req.param("libraryId"),
          c.req.param("bookId"),
          requireUserId(c)
        );
        return library && book ? { library, book } : null;
      });

      if (
        !source ||
        source.book.status === "missing" ||
        source.book.format === "image-folder"
      ) {
        return c.json(
          createApiError("NOT_FOUND", "Book source not found."),
          404
        );
      }

      if (source.library.kind === "encrypted") {
        const encryptor = encryptedKeyring.get(source.library.id);

        if (!encryptor) {
          return c.json(
            createApiError(
              "LIBRARY_LOCKED",
              "Unlock this library before reading."
            ),
            423
          );
        }

        try {
          return await createEncryptedSourceResponse({
            request: c.req.raw,
            library: source.library,
            relativePath: source.book.relativePath,
            encryptor
          });
        } catch {
          return c.json(
            createApiError("NOT_FOUND", "Book source not found."),
            404
          );
        }
      }

      try {
        const sourcePath = await resolveLibrarySource(
          source.library.canonicalRootPath,
          source.book.relativePath
        );
        return await createFileResponse({
          request: c.req.raw,
          filePath: sourcePath,
          contentType: getBookSourceContentType(source.book.relativePath),
          cacheControl: "private, no-cache",
          dispositionFileName: basename(source.book.relativePath)
        });
      } catch {
        return c.json(
          createApiError("NOT_FOUND", "Book source not found."),
          404
        );
      }
    }
  );

  app.on(
    ["GET", "HEAD"],
    "/api/libraries/:libraryId/books/:bookId/pages/:pageNumber/image",
    async (c) => {
      const pageNumber = Number(c.req.param("pageNumber"));

      if (!Number.isInteger(pageNumber) || pageNumber < 1) {
        return c.json(
          createApiError("INVALID_INPUT", "Page number is invalid."),
          400
        );
      }

      const source = await withDatabase((database) => {
        const library = findLibrary(database, c.req.param("libraryId"));
        const book = findBookDetail(
          database,
          c.req.param("libraryId"),
          c.req.param("bookId"),
          requireUserId(c)
        );
        const page = findBookPage(
          database,
          c.req.param("libraryId"),
          c.req.param("bookId"),
          pageNumber
        );
        return library && book && page ? { library, book, page } : null;
      });

      if (!source || source.book.status === "missing") {
        return c.json(createApiError("NOT_FOUND", "Page not found."), 404);
      }

      if (
        source.library.kind === "encrypted" &&
        !encryptedKeyring.isUnlocked(source.library.id)
      ) {
        return c.json(
          createApiError(
            "LIBRARY_LOCKED",
            "Unlock this library before reading."
          ),
          423
        );
      }

      if (
        source.library.kind === "directory" &&
        source.page.sourceType === "file" &&
        source.page.relativePath
      ) {
        try {
          const sourcePath = await resolveLibrarySource(
            source.library.canonicalRootPath,
            source.page.relativePath
          );
          return await createFileResponse({
            request: c.req.raw,
            filePath: sourcePath,
            contentType:
              source.page.mimeType ??
              getImageContentType(source.page.relativePath),
            cacheControl: "private, max-age=60"
          });
        } catch {
          return c.json(createApiError("NOT_FOUND", "Page not found."), 404);
        }
      }

      const image =
        source.library.kind === "encrypted"
          ? await withDecryptedSource(
              {
                library: source.library,
                relativePath: source.page.relativePath ?? "",
                encryptor: encryptedKeyring.get(source.library.id)!,
                cacheDir: join(paths.cacheDir, "encrypted-library-plaintext"),
                signal: c.req.raw.signal
              },
              (sourcePath) =>
                readPageImageFromPath(sourcePath, source.page, c.req.raw.signal)
            ).catch(() => null)
          : await readPageImage(source, c.req.raw.signal);

      // The library can be locked while a page is being rendered.
      if (
        source.library.kind === "encrypted" &&
        !encryptedKeyring.isUnlocked(source.library.id)
      ) {
        return c.json(
          createApiError(
            "LIBRARY_LOCKED",
            "Unlock this library before reading."
          ),
          423
        );
      }
      if (!image) {
        return c.json(createApiError("NOT_FOUND", "Page not found."), 404);
      }

      return createBufferResponse({
        request: c.req.raw,
        data: image,
        cacheControl:
          source.library.kind === "encrypted"
            ? "private, no-store"
            : "private, max-age=60",
        contentType:
          source.page.mimeType ??
          getImageContentType(source.page.entryPath ?? source.page.relativePath)
      });
    }
  );

  app.get("/api/libraries/:libraryId/books/:bookId/thumbnail", async (c) => {
    const libraryId = c.req.param("libraryId");
    const { thumbnail, encrypted } = await withDatabase((database) => ({
      thumbnail: findBookThumbnail(database, libraryId, c.req.param("bookId")),
      encrypted: findLibrary(database, libraryId)?.kind === "encrypted"
    }));

    if (encrypted && !encryptedKeyring.isUnlocked(libraryId)) {
      return c.json(
        createApiError("LIBRARY_LOCKED", "Unlock this library before reading."),
        423
      );
    }

    if (!thumbnail) {
      return c.json(createApiError("NOT_FOUND", "Thumbnail not found."), 404);
    }

    try {
      return new Response(await readFile(thumbnail.path), {
        headers: {
          "Cache-Control": encrypted
            ? "private, no-store"
            : "private, max-age=300",
          "Content-Type": "image/webp"
        }
      });
    } catch {
      return c.json(createApiError("NOT_FOUND", "Thumbnail not found."), 404);
    }
  });

  app.get("/api/libraries/:libraryId/jobs", async (c) => {
    const jobs = await withDatabase((database) =>
      findLibrary(database, c.req.param("libraryId"))
        ? listJobs(database, c.req.param("libraryId"))
        : null
    );
    return jobs
      ? c.json(
          backgroundJobListResponseSchema.parse({
            jobs: jobs.map(toJobResponse)
          })
        )
      : c.json(createApiError("NOT_FOUND", "Library not found."), 404);
  });

  app.get("/api/libraries/:libraryId/jobs/:jobId", async (c) => {
    const job = await withDatabase((database) =>
      findJob(database, c.req.param("libraryId"), c.req.param("jobId"))
    );
    return job
      ? c.json(backgroundJobSchema.parse(toJobResponse(job)))
      : c.json(createApiError("NOT_FOUND", "Job not found."), 404);
  });

  app.get("/api/libraries/:libraryId/jobs/:jobId/failures", async (c) => {
    const query = scanFailureListQuerySchema.safeParse(c.req.query());

    if (!query.success) {
      return c.json(
        createApiError("INVALID_INPUT", "Scan failure pagination is invalid."),
        400
      );
    }

    const page = await withDatabase((database) =>
      listScanFailures(
        database,
        c.req.param("libraryId"),
        c.req.param("jobId"),
        query.data
      )
    );

    return page
      ? c.json(
          scanFailureListResponseSchema.parse({
            ...page,
            failures: page.failures.map(toScanFailureResponse)
          })
        )
      : c.json(createApiError("NOT_FOUND", "Job not found."), 404);
  });

  app.post("/api/libraries/:libraryId/jobs/scan", async (c) => {
    const config = readConfig();
    const job = await withDatabase((database) => {
      const library = findLibrary(database, c.req.param("libraryId"));

      if (!library) {
        return { status: "not-found" as const };
      }

      if (library.kind === "encrypted") {
        return { status: "not-supported" as const };
      }

      if (
        listJobs(database, library.id).some(
          (item) => item.status === "queued" || item.status === "running"
        )
      ) {
        return { status: "busy" as const };
      }

      return {
        status: "created" as const,
        job: createJob(database, {
          libraryId: library.id,
          type: "scan-library",
          payload: {}
        })
      };
    });

    if (job.status !== "created") {
      return job.status === "not-found"
        ? c.json(createApiError("NOT_FOUND", "Library not found."), 404)
        : job.status === "not-supported"
          ? c.json(
              createApiError(
                "LIBRARY_NOT_ENCRYPTED",
                "Encrypted libraries receive books through file import."
              ),
              409
            )
          : c.json(
              createApiError("LIBRARY_BUSY", "Library has an active job."),
              409
            );
    }

    jobQueue.add(job.job.id, (signal) =>
      runLibraryScanJob({
        databasePath: paths.databasePath,
        thumbnailDir: paths.thumbnailDir,
        thumbnailsEnabled: config.thumbnails.enabled,
        libraryId: job.job.libraryId,
        jobId: job.job.id,
        signal
      })
    );

    return c.json(backgroundJobSchema.parse(toJobResponse(job.job)), 201);
  });

  app.delete("/api/libraries/:libraryId/jobs/:jobId", async (c) => {
    const result = await withDatabase((database) =>
      cancelJob(database, c.req.param("libraryId"), c.req.param("jobId"))
    );

    if (result === "not-found") {
      return c.json(createApiError("NOT_FOUND", "Job not found."), 404);
    }

    if (result === "not-cancellable") {
      return c.json(
        createApiError("INVALID_INPUT", "Job cannot be cancelled."),
        409
      );
    }

    jobQueue.cancel(c.req.param("jobId"));
    const job = await withDatabase((database) =>
      findJob(database, c.req.param("libraryId"), c.req.param("jobId"))
    );
    return c.json(backgroundJobSchema.parse(toJobResponse(job as JobRecord)));
  });

  app.use(
    "*",
    serveStatic({
      root: publicDir
    })
  );

  app.get("*", async (c) => {
    try {
      return c.html(await readFile(join(publicDir, "200.html"), "utf8"));
    } catch {
      return c.notFound();
    }
  });

  return app;
};

type WithDatabase = <Value>(
  callback: (database: BunkobankDatabase) => Value | Promise<Value>
) => Promise<Value>;

/**
 * Runs a callback only when the URL library exists.
 */
const withScopedLibrary = async <Value>(
  context: Context,
  withDatabase: WithDatabase,
  callback: (database: BunkobankDatabase, library: LibraryRecord) => Value
): Promise<Value | Response> =>
  withDatabase((database) => {
    const library = findLibrary(database, context.req.param("libraryId") ?? "");
    return library
      ? callback(database, library)
      : context.json(createApiError("NOT_FOUND", "Library not found."), 404);
  });

/**
 * Returns the authenticated user id established by API middleware.
 */
const requireUserId = (context: Context): string => {
  const user = context.get("user") as { id?: string } | null;

  if (!user?.id) {
    throw new Error("Authenticated user is missing.");
  }

  return user.id;
};

/**
 * Converts an internal library record to its authenticated API representation.
 */
const toLibraryResponse = (library: LibraryRecord, isUnlocked: boolean) => ({
  id: library.id,
  name: library.name,
  kind: library.kind,
  lockState:
    library.kind === "encrypted"
      ? isUnlocked
        ? "unlocked"
        : "locked"
      : "not-applicable",
  rootPath: library.rootPath,
  createdAt: library.createdAt.toISOString(),
  updatedAt: library.updatedAt.toISOString()
});

/**
 * Converts a user-owned collection without exposing its user identifier.
 */
const toCollectionResponse = (collection: CollectionRecord) => ({
  id: collection.id,
  libraryId: collection.libraryId,
  name: collection.name,
  bookCount: collection.bookCount,
  createdAt: collection.createdAt.toISOString(),
  updatedAt: collection.updatedAt.toISOString()
});

/**
 * Converts a background job to its API representation.
 */
const toJobResponse = (job: JobRecord) => ({
  id: job.id,
  libraryId: job.libraryId,
  type: job.type,
  status: job.status,
  payload: job.payload,
  progress: job.progress,
  error: job.error,
  canCancel: job.status === "queued" || job.status === "running",
  createdAt: job.createdAt.toISOString(),
  updatedAt: job.updatedAt.toISOString()
});

/**
 * Converts one persisted scan failure to its path-safe API representation.
 */
const toScanFailureResponse = (failure: ScanFailureRecord) => ({
  id: failure.id,
  jobId: failure.jobId,
  kind: failure.kind,
  relativePath: failure.relativePath,
  format: failure.format,
  code: failure.code,
  createdAt: failure.createdAt.toISOString()
});

/**
 * Validates and canonicalizes a server-side absolute library directory.
 */
const validateLibraryRoot = async (
  rootPath: string,
  writable = false
): Promise<{ rootPath: string; canonicalRootPath: string } | null> => {
  if (!isAbsolute(rootPath)) {
    return null;
  }

  try {
    const resolvedRootPath = resolve(rootPath);
    await access(
      resolvedRootPath,
      constants.R_OK | (writable ? constants.W_OK : 0)
    );
    const rootStat = await stat(resolvedRootPath);

    if (!rootStat.isDirectory()) {
      return null;
    }

    return {
      rootPath: resolvedRootPath,
      canonicalRootPath: await realpath(resolvedRootPath)
    };
  } catch {
    return null;
  }
};

interface ReadPageImageInput {
  library: LibraryRecord;
  book: ReturnType<typeof findBookDetail> extends infer Value
    ? Exclude<Value, null>
    : never;
  page: ReturnType<typeof findBookPage> extends infer Value
    ? Exclude<Value, null>
    : never;
}

/**
 * Reads or renders a page using only canonical root and relative locators.
 */
const readPageImage = async (
  { library, page }: ReadPageImageInput,
  signal?: AbortSignal
): Promise<Uint8Array | null> => {
  if (!page.relativePath) {
    return null;
  }

  let sourcePath: string;

  try {
    sourcePath = await resolveLibrarySource(
      library.canonicalRootPath,
      page.relativePath
    );
  } catch {
    return null;
  }

  return readPageImageFromPath(sourcePath, page, signal);
};

/** Reads or renders one page from an already-resolved plaintext source file. */
const readPageImageFromPath = async (
  sourcePath: string,
  page: ReadPageImageInput["page"],
  signal?: AbortSignal
): Promise<Uint8Array | null> => {
  if (page.sourceType === "file") {
    try {
      return new Uint8Array(await readFile(sourcePath));
    } catch {
      return null;
    }
  }

  if (
    (page.sourceType === "archive-entry" ||
      page.sourceType === "packed-archive-entry") &&
    page.entryPath
  ) {
    return page.sourceType === "packed-archive-entry"
      ? readPackedArchiveImageEntry(sourcePath, page.entryPath)
      : readArchiveImageEntry(sourcePath, page.entryPath);
  }

  if (page.sourceType === "pdf-page" && page.sourcePageNumber) {
    try {
      return await renderPdfPageImageInChildProcess(
        sourcePath,
        page.sourcePageNumber,
        {},
        signal
      );
    } catch {
      signal?.throwIfAborted();
      return null;
    }
  }

  if (page.sourceType === "epub-page" && page.sourcePageNumber) {
    return renderEpubPageImage(sourcePath, page.sourcePageNumber);
  }

  return null;
};

/**
 * Resolves a relative source while proving it remains within a library root.
 */
const resolveLibrarySource = async (
  canonicalRootPath: string,
  relativePath: string
): Promise<string> => {
  const sourcePath = resolve(canonicalRootPath, relativePath);
  const pathFromRoot = relative(canonicalRootPath, sourcePath);

  if (pathFromRoot.startsWith("..") || isAbsolute(pathFromRoot)) {
    throw new Error("Source path escaped the library root.");
  }

  const canonicalSourcePath = await realpath(sourcePath);
  const canonicalPathFromRoot = relative(
    canonicalRootPath,
    canonicalSourcePath
  );

  if (
    canonicalPathFromRoot.startsWith("..") ||
    isAbsolute(canonicalPathFromRoot)
  ) {
    throw new Error("Source path escaped the library root.");
  }

  return canonicalSourcePath;
};

/**
 * Infers a safe response MIME type from an image locator.
 */
const getImageContentType = (path: string | null): string => {
  const extension = extname(path ?? "").toLocaleLowerCase();

  if (extension === ".jpg" || extension === ".jpeg") {
    return "image/jpeg";
  }

  if (extension === ".gif") {
    return "image/gif";
  }

  if (extension === ".webp") {
    return "image/webp";
  }

  if (extension === ".avif") {
    return "image/avif";
  }

  return "image/png";
};

/**
 * Infers the response MIME type for every supported file-backed book format.
 */
const getBookSourceContentType = (path: string): string => {
  const extension = extname(path).toLocaleLowerCase();

  if (extension === ".pdf") {
    return "application/pdf";
  }

  if (extension === ".epub") {
    return "application/epub+zip";
  }

  if (extension === ".rar" || extension === ".cbr") {
    return "application/vnd.rar";
  }

  if (extension === ".7z") {
    return "application/x-7z-compressed";
  }

  if (extension === ".zip" || extension === ".cbz") {
    return "application/zip";
  }

  return "application/octet-stream";
};

/**
 * Removes a thumbnail only when its path is inside the central thumbnail dir.
 */
const unlinkCentralThumbnail = async (
  thumbnailPath: string,
  thumbnailDir: string
): Promise<void> => {
  const resolvedThumbnailPath = resolve(thumbnailPath);
  const pathFromThumbnailDir = relative(
    resolve(thumbnailDir),
    resolvedThumbnailPath
  );

  if (
    pathFromThumbnailDir.startsWith("..") ||
    isAbsolute(pathFromThumbnailDir)
  ) {
    return;
  }

  try {
    await unlink(resolvedThumbnailPath);
  } catch {
    // Missing central thumbnail files do not block metadata deletion.
  }
};

/**
 * Maps domain conflicts to stable API responses.
 */
const handleLibraryDomainError = (
  context: Context,
  error: unknown
): Response => {
  const code =
    error instanceof Error && "code" in error
      ? (error as BunkobankDomainError).code
      : null;

  if (code === "LIBRARY_NAME_CONFLICT") {
    return context.json(
      createApiError(
        "LIBRARY_NAME_CONFLICT",
        "A library with the same name already exists."
      ),
      409
    );
  }

  if (code === "LIBRARY_PATH_CONFLICT") {
    return context.json(
      createApiError(
        "LIBRARY_PATH_CONFLICT",
        "Library path overlaps another library."
      ),
      409
    );
  }

  throw error;
};

/** Extracts a stable library or BEC1 error code without exposing its message. */
const getErrorCode = (error: unknown): string | null =>
  error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : null;

/** Identifies a password authentication failure from the BEC1 package. */
const isBec1AuthenticationFailure = (error: unknown): boolean =>
  getErrorCode(error) === "AUTHENTICATION_FAILED";

/**
 * Maps collection name conflicts to a stable API response.
 */
const handleCollectionDomainError = (
  context: Context,
  error: unknown
): Response => {
  const code =
    error instanceof Error && "code" in error
      ? (error as BunkobankDomainError).code
      : null;

  if (code === "COLLECTION_NAME_CONFLICT") {
    return context.json(
      createApiError(
        "COLLECTION_NAME_CONFLICT",
        "A collection with the same name already exists."
      ),
      409
    );
  }

  throw error;
};

/**
 * Creates a validated stable API error body.
 */
const createApiError = (code: ApiErrorCode, message: string) =>
  apiErrorResponseSchema.parse({ code, message });

/**
 * Converts JSON schema failures to the shared API error representation.
 */
const invalidInputHook = (result: { success: boolean }, context: Context) =>
  result.success
    ? undefined
    : context.json(
        createApiError("INVALID_INPUT", "Request body is invalid."),
        400
      );

/**
 * Returns whether a route is available before authentication.
 */
const isPublicApiRoute = (path: string): boolean =>
  path === "/api/health" ||
  path === "/api/setup/status" ||
  path === "/api/setup/initial-user" ||
  path.startsWith("/api/auth/");

/**
 * Detects Better Auth signup routes that must remain disabled after setup.
 */
const isAuthSignUpRoute = (path: string): boolean =>
  path.includes("/sign-up/") || path.endsWith("/sign-up");

/**
 * Serializes an async mutation without introducing a class.
 */
const createExclusiveRunner = () => {
  let pending: Promise<void> = Promise.resolve();

  return async <Value>(operation: () => Promise<Value>): Promise<Value> => {
    const result = pending.then(operation, operation);
    pending = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  };
};

/**
 * Returns the production directory containing generated Nuxt assets.
 */
const getDefaultPublicDir = (): string =>
  resolve(dirname(fileURLToPath(import.meta.url)), "..", "public");
