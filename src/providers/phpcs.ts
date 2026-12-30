import { spawn } from "child_process";
import { extname } from "path";
import {
  Diagnostic,
  DiagnosticSeverity,
  languages,
  window,
  TextDocument,
  workspace,
  Range,
  Position,
  Uri,
  DocumentFilter,
} from "vscode";
import { DrupalWorkspaceProvider } from "../base/drupal-workspace-provider";
import { getPackage } from "../utils/get-package";

const LINTER_MESSAGE_TYPE = {
  ERROR: DiagnosticSeverity.Error,
  WARNING: DiagnosticSeverity.Warning,
} as const;

type LinterMessageTypeValue = keyof typeof LINTER_MESSAGE_TYPE;

interface LinterMessage {
  message: string;
  source: string;
  severity: number;
  fixable: boolean;
  type: LinterMessageTypeValue;
  line: number;
  column: number;
}

const pack = getPackage();

export class PHPCSProvider extends DrupalWorkspaceProvider {
  extensions: string;
  collection = languages.createDiagnosticCollection();
  documentFilters: DocumentFilter[] = ["php", "twig"].map((language) => ({
    language,
    scheme: "file",
    pattern: this.drupalWorkspace.getRelativePattern("**"),
  }));

  constructor(arg: ConstructorParameters<typeof DrupalWorkspaceProvider>[0]) {
    super(arg);

    this.disposables.push(this.collection);

    this.extensions = pack.contributes.languages
      .map((lang: { id: string; extensions: string[] }) =>
        lang.extensions.map((item) => item.substring(1)).join(","),
      )
      .join(",");

    if (window.activeTextEditor) {
      const doc = window.activeTextEditor.document;
      this.validate(doc).catch(() =>
        this.logError(`Document validation failed: ${doc.uri.fsPath}`),
      );
    }

    window.onDidChangeActiveTextEditor(
      (editor) => {
        if (editor) {
          const doc = editor.document;
          this.validate(doc).catch(() =>
            this.logError(`Document validation failed: ${doc.uri.fsPath}`),
          );
        }
      },
      this,
      this.disposables,
    );

    workspace.onDidChangeTextDocument(
      (e) => {
        const doc = e.document;
        this.validate(e.document).catch(() =>
          this.logError(`Document validation failed: ${doc.uri.fsPath}`),
        );
      },
      this,
      this.disposables,
    );

    workspace.onDidCloseTextDocument(
      this.clearDiagnostics,
      this,
      this.disposables,
    );
  }

  clearDiagnostics(doc: TextDocument) {
    if (this.collection.has(doc.uri)) {
      this.collection.set(doc.uri, []);
    }
  }

  async validate(document: TextDocument): Promise<void> {
    this.clearDiagnostics(document);

    if (languages.match(this.documentFilters, document) === 0) {
      return;
    }

    const config = this.config;

    if (!config.get("enabled")) {
      return;
    }

    let executablePath = config.get<string>("executablePath", "");

    if (executablePath === "") {
      executablePath = Uri.joinPath(
        this.drupalWorkspace.workspaceFolder.uri,
        "vendor/bin/phpcs",
      ).fsPath;
    }

    return new Promise((resolve, reject) => {
      const filePath = document.uri.fsPath;
      const spawnOptions = {
        cwd: this.drupalWorkspace.workspaceFolder.uri.fsPath,
        encoding: "utf8",
        timeout: 1000 * 60 * 1, // 1 minute
      };
      const args = [
        ...config.get("args", []),
        "-q",
        "--report=json",
        // phpcs applies --ignore and exclude-pattern only if it knows the path.
        // It then also skips unknown extensions, such as .module or .twig.
        `--stdin-path=${filePath}`,
        `--extensions=${extname(filePath).substring(1)}`,
        "-",
      ];

      // TODO: add abort signal
      const process = spawn(executablePath, args, spawnOptions);
      let result: string = "";
      let stderr: string | Error = "";

      process.stdout.on("data", (data) => {
        result += data.toString();
      });

      process.stderr.on("data", (data) => {
        if (stderr instanceof String === false) {
          stderr = "";
        }

        stderr += data;
      });

      process.on("error", (err) => {
        stderr = err;
      });

      process.on("close", (code) => {
        if (/No files were checked/.test(stderr.toString())) {
          // phpcs 4 reports an excluded file as an error
          resolve();
        } else if (stderr) {
          this.logError(`Exit code ${code}: ${stderr}`);
          reject();
        } else if (result) {
          if (/^ERROR/.test(result)) {
            stderr += result;
            reject();
            return;
          }

          try {
            const json = JSON.parse(result);
            const diagnostics: Diagnostic[] = [];
            // An excluded file is not listed, and basepath shortens the path
            const [file] = Object.values<{ messages: LinterMessage[] }>(
              json.files,
            );
            const messages = file ? file.messages : [];

            if (!Array.isArray(messages)) {
              throw new Error("Responce messages is not an array");
            }

            for (const obj of messages) {
              const line = obj.line - 1;
              const character = obj.column;

              diagnostics.push({
                severity: LINTER_MESSAGE_TYPE[obj.type],
                message: obj.message,
                source: this.source,
                range: new Range(
                  new Position(line, character),
                  new Position(line, character),
                ),
              });
            }

            this.collection.set(document.uri, diagnostics);

            const relativePath = workspace.asRelativePath(document.uri, false);
            this.logInfo(`Successfully validated ${relativePath}`);

            resolve();
          } catch (error) {
            stderr += `Parsing error: ${error}`;
            reject();
            return;
          }
        } else {
          this.logError(`Exit code ${code}: Unexpected error`);
          reject(new Error(`PHPCS process exited with code ${code}`));
        }
      });

      process.stdin.write(document.getText());
      process.stdin.end();
    });
  }

  get name() {
    return "phpcs";
  }
}
