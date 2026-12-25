// packages/prompt/src/prompt-builder.ts

import { renderTemplate, hashContent, isTemplateTruthy } from "./template-engine.js";
import { PromptLoader, type PromptLoaderOptions } from "./prompt-loader.js";
import {
  VariableRegistry,
  registerBuiltinVariables,
} from "./variable-registry.js";
import { DEFAULT_TEMPLATE, CONCISE_TEMPLATE } from "./default-prompt.js";
import {
  VariableSource,
  type BuiltPrompt,
  type PromptBuildOptions,
} from "./types.js";

const DYNAMIC_VAR_NAMES = [
  "timestamp",
  "provider_instructions",
  "mcp_instructions",
] as const;

const DYNAMIC_VAR_SET = new Set<string>(DYNAMIC_VAR_NAMES);

/** Strip leading/trailing whitespace and collapse 3+ consecutive newlines from omitted conditional blocks. */
function normalizeRenderedSections(rendered: string): string {
  return rendered.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Fluent prompt builder.
 *
 * Usage:
 *   const prompt = PromptBuilder.create()
 *     .useTemplate('deepseek.tpl')
 *     .setVariables({ agent_name: 'helm' })
 *     .applyOutputStyle('concise')
 *     .append('Always respond in Chinese')
 *     .build();
 */
export class PromptBuilder {
  private loader: PromptLoader;
  private registry: VariableRegistry;
  private templateName = "default";
  private templateContent: string | null = null;
  private hasExplicitTemplate = false;
  private outputStyleBody: string | null = null;
  private outputStyleKeepCoding = true;
  private appendParts: string[] = [];
  private systemPromptOverride: string | null | undefined = undefined;
  // undefined = use template, null = no system prompt, string = custom

  private constructor(loaderOptions: PromptLoaderOptions = {}) {
    this.loader = new PromptLoader(loaderOptions);
    this.registry = new VariableRegistry();
  }

  /**
   * Create a new PromptBuilder instance.
   */
  static create(loaderOptions: PromptLoaderOptions = {}): PromptBuilder {
    return new PromptBuilder(loaderOptions);
  }

  /**
   * Create an independent clone of this builder so derived variants do not mutate the original.
   */
  clone(): PromptBuilder {
    const copy = new PromptBuilder();
    copy.loader = this.loader.clone();
    copy.registry = this.registry.clone();
    copy.templateName = this.templateName;
    copy.templateContent = this.templateContent;
    copy.hasExplicitTemplate = this.hasExplicitTemplate;
    copy.outputStyleBody = this.outputStyleBody;
    copy.outputStyleKeepCoding = this.outputStyleKeepCoding;
    copy.appendParts = [...this.appendParts];
    copy.systemPromptOverride = this.systemPromptOverride;
    return copy;
  }

  /**
   * Load a template by name (file-based with provider fallback for "default").
   * Supports built-in "concise" template when no external override exists.
   */
  useTemplate(name: string): this {
    this.templateName = name;
    this.hasExplicitTemplate = name !== "default";
    const loaded = this.loader.loadTemplate(name);
    if (loaded !== null) {
      this.templateContent = loaded;
    } else if (name === "concise") {
      this.templateContent = CONCISE_TEMPLATE;
    } else {
      this.templateContent = null;
    }
    return this;
  }

  /**
   * Load a prompt template directly from an explicit file path.
   */
  useTemplateFile(filePath: string): this {
    const content = this.loader.loadTemplateFile(filePath);
    if (content !== null) {
      this.templateName = filePath;
      this.templateContent = content;
      this.hasExplicitTemplate = true;
    }
    return this;
  }

  /**
   * Set the provider name for per-provider template resolution.
   * Respects explicit templates chosen via useTemplate()/useTemplateFile(),
   * and resets stale per-provider templates when switching providers.
   */
  withProvider(providerName: string): this {
    const normalizedProvider = providerName || "default";
    this.loader.setProviderName(normalizedProvider);

    if (!this.hasExplicitTemplate) {
      if (normalizedProvider !== "default") {
        const providerTemplate = this.loader.loadTemplate(normalizedProvider);
        if (providerTemplate !== null) {
          this.templateContent = providerTemplate;
          this.templateName = normalizedProvider;
          return this;
        }
      }
      this.templateContent = this.loader.loadTemplate("default");
      this.templateName = "default";
    }

    return this;
  }

  /**
   * Register builtin variables (agent_name, timestamp, etc.).
   * Clears prior builtin-only dynamic instructions when omitted on subsequent calls.
   */
  registerBuiltins(options: PromptBuildOptions): this {
    registerBuiltinVariables(this.registry, {
      agentName: options.agentName,
      providerName: options.providerName,
      modelName: options.modelName,
      toolCount: options.toolCount,
    });

    // Dynamic variables — update or clear stale builtin values without disturbing higher-priority overrides
    if (options.mcpInstructions) {
      this.registry.set("mcp_instructions", options.mcpInstructions, VariableSource.BUILTIN);
    } else if (this.registry.getSource("mcp_instructions") === VariableSource.BUILTIN) {
      this.registry.delete("mcp_instructions");
    }

    if (options.providerInstructions) {
      this.registry.set("provider_instructions", options.providerInstructions, VariableSource.BUILTIN);
    } else if (this.registry.getSource("provider_instructions") === VariableSource.BUILTIN) {
      this.registry.delete("provider_instructions");
    }

    return this;
  }

  /**
   * Load variables from vars.json files (global first, then project-level override).
   */
  loadVarsFiles(): this {
    const layered = this.loader.loadVarsFilesLayered();
    if (layered.global) {
      for (const [key, value] of Object.entries(layered.global)) {
        this.registry.set(key, value, VariableSource.GLOBAL_FILE);
      }
    }
    if (layered.project) {
      for (const [key, value] of Object.entries(layered.project)) {
        this.registry.set(key, value, VariableSource.PROJECT_FILE);
      }
    }
    return this;
  }

  /**
   * Set variables from CLI --prompt-var flags.
   */
  setVariables(vars: Record<string, string>, source = VariableSource.CLI_FLAG): this {
    for (const [key, value] of Object.entries(vars)) {
      if (typeof value === "string") {
        this.registry.set(key, value, source);
      }
    }
    return this;
  }

  /**
   * Set a direct system prompt override (--system-prompt flag).
   * undefined = use template, null = no system prompt, string = custom text.
   */
  setSystemPromptOverride(prompt: string | null | undefined): this {
    this.systemPromptOverride = prompt;
    return this;
  }

  /**
   * Apply an output style (appended to prompt, or replacing coding instructions
   * when front-matter sets `keep-coding-instructions: false`).
   */
  applyOutputStyle(styleName: string): this {
    const style = this.loader.loadOutputStyle(styleName);
    if (style) {
      this.outputStyleBody = style.body;
      this.outputStyleKeepCoding = style.keepCodingInstructions;
    } else if (styleName === "concise" && this.templateContent === null) {
      this.templateContent = CONCISE_TEMPLATE;
      this.templateName = "concise";
      this.outputStyleBody = null;
      this.outputStyleKeepCoding = true;
    }
    return this;
  }

  /**
   * Append a user string to the prompt (--append-prompt flag).
   * Calling append() multiple times accumulates unique non-empty entries in order.
   */
  append(text: string): this {
    const trimmed = text.trim();
    if (trimmed) {
      this.appendParts.push(trimmed);
    }
    return this;
  }

  /**
   * Build the final prompt without mutating builder state (safe for repeated calls).
   *
   * Progressive loading:
   *   - static: template without dynamic variables (cacheable)
   *   - dynamic: dynamic variable values in canonical order (timestamp, provider_instructions, mcp_instructions)
   *   - append: deduplicated output style + user append
   */
  build(): BuiltPrompt {
    // null = explicitly no system prompt
    if (this.systemPromptOverride === null) {
      return {
        content: "",
        layers: { static: "", dynamic: "", append: "" },
        cacheKey: hashContent(""),
        templateName: "override",
      };
    }

    // string = direct override, bypass template
    if (this.systemPromptOverride !== undefined) {
      const content = this.systemPromptOverride;
      return {
        content,
        layers: { static: content, dynamic: "", append: "" },
        cacheKey: hashContent(content),
        templateName: "override",
      };
    }

    // When output style sets keep-coding-instructions: false, omit the coding template
    const useBaseTemplate = !(this.outputStyleBody !== null && this.outputStyleKeepCoding === false);
    const template = useBaseTemplate ? (this.templateContent ?? DEFAULT_TEMPLATE) : "";

    const allVars = this.registry.toRecord();

    // Separate static and dynamic variables (null-prototype objects)
    const staticVars = Object.create(null) as Record<string, string>;
    const dynamicVars = Object.create(null) as Record<string, string>;

    for (const [key, value] of Object.entries(allVars)) {
      if (DYNAMIC_VAR_SET.has(key)) {
        dynamicVars[key] = value;
      } else {
        staticVars[key] = value;
      }
    }

    // Render static layer: only insert placeholders for truthy dynamic vars
    // so unset or falsy {{#if dynamic_var}} blocks match fullRender accurately.
    const staticPlaceholders = Object.create(null) as Record<string, string>;
    Object.assign(staticPlaceholders, staticVars);
    for (const name of DYNAMIC_VAR_NAMES) {
      if (Object.hasOwn(dynamicVars, name) && isTemplateTruthy(dynamicVars[name])) {
        staticPlaceholders[name] = `{{${name}}}`;
      }
    }
    const staticLayer = template
      ? normalizeRenderedSections(renderTemplate(template, staticPlaceholders))
      : "";

    // Render full template with all vars (single pass)
    const fullRender = template
      ? normalizeRenderedSections(renderTemplate(template, allVars))
      : "";

    // Build append layer (strip empty sections, deduplicate preserving first-seen order)
    const combinedAppendParts: string[] = [];
    const seenAppend = new Set<string>();
    const addAppendPart = (raw: string | null) => {
      if (!raw) return;
      const trimmed = raw.trim();
      if (!trimmed || seenAppend.has(trimmed)) return;
      seenAppend.add(trimmed);
      combinedAppendParts.push(trimmed);
    };

    addAppendPart(this.outputStyleBody);
    for (const part of this.appendParts) {
      addAppendPart(part);
    }
    const appendLayer = combinedAppendParts.join("\n\n");

    // Dynamic layer in deterministic canonical order
    const dynamicLayer = DYNAMIC_VAR_NAMES
      .filter((name) => Object.hasOwn(dynamicVars, name) && isTemplateTruthy(dynamicVars[name]))
      .map((name) => `${name}: ${dynamicVars[name]}`)
      .join("\n");

    // Compose final content
    const content = [fullRender, appendLayer].filter(Boolean).join("\n\n");

    return {
      content,
      layers: {
        static: staticLayer,
        dynamic: dynamicLayer,
        append: appendLayer,
      },
      cacheKey: hashContent(`${staticLayer}\0${appendLayer}`),
      templateName: this.templateName,
    };
  }
}

/**
 * Quick helper: build a prompt with sensible defaults.
 */
export function buildDefaultPrompt(options: PromptBuildOptions & {
  appendPrompt?: string;
  outputStyle?: string;
  systemPromptOverride?: string | null;
  loaderOptions?: PromptLoaderOptions;
} = {}): BuiltPrompt {
  const builder = PromptBuilder.create(options.loaderOptions)
    .registerBuiltins(options);

  if ("systemPromptOverride" in options) {
    builder.setSystemPromptOverride(options.systemPromptOverride);
  }

  if (options.outputStyle) {
    builder.applyOutputStyle(options.outputStyle);
  }

  if (options.appendPrompt) {
    builder.append(options.appendPrompt);
  }

  return builder.build();
}
