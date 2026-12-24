// packages/prompt/src/prompt-builder.ts

import { renderTemplate, hashContent } from "./template-engine.js";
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
   * Load a template by name (file-based with provider fallback).
   * Supports built-in "concise" template when no external override exists.
   */
  useTemplate(name: string): this {
    this.templateName = name;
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
    }
    return this;
  }

  /**
   * Set the provider name for per-provider template resolution.
   */
  withProvider(providerName: string): this {
    this.loader.setProviderName(providerName);
    const providerTemplate = this.loader.loadTemplate("default");
    if (providerTemplate !== null) {
      this.templateContent = providerTemplate;
      this.templateName = providerName;
    }
    return this;
  }

  /**
   * Register builtin variables (agent_name, timestamp, etc.).
   */
  registerBuiltins(options: PromptBuildOptions): this {
    registerBuiltinVariables(this.registry, {
      agentName: options.agentName,
      providerName: options.providerName,
      modelName: options.modelName,
      toolCount: options.toolCount,
    });

    // Dynamic variables
    if (options.mcpInstructions) {
      this.registry.set("mcp_instructions", options.mcpInstructions, VariableSource.BUILTIN);
    }
    if (options.providerInstructions) {
      this.registry.set("provider_instructions", options.providerInstructions, VariableSource.BUILTIN);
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
      this.registry.set(key, value, source);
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
    } else if (styleName === "concise" && !this.templateContent) {
      this.templateContent = CONCISE_TEMPLATE;
      this.templateName = "concise";
    }
    return this;
  }

  /**
   * Append a user string to the prompt (--append-prompt flag).
   * Calling append() multiple times accumulates entries in order.
   */
  append(text: string): this {
    if (text) {
      this.appendParts.push(text);
    }
    return this;
  }

  /**
   * Build the final prompt.
   *
   * Progressive loading:
   *   - static: template without dynamic variables (cacheable)
   *   - dynamic: dynamic variable values (timestamp, provider_instructions)
   *   - append: output style + user append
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

    const dynamicVarNames = new Set([
      "timestamp",
      "provider_instructions",
      "mcp_instructions",
    ]);

    const allVars = this.registry.toRecord();

    // Separate static and dynamic variables
    const staticVars = Object.create(null) as Record<string, string>;
    const dynamicVars: Record<string, string> = {};

    for (const [key, value] of Object.entries(allVars)) {
      if (dynamicVarNames.has(key)) {
        dynamicVars[key] = value;
      } else {
        staticVars[key] = value;
      }
    }

    // Render static layer: only insert placeholders for dynamic vars that actually have values
    // so unset {{#if dynamic_var}} blocks don't leak placeholder text into the static layer.
    const staticPlaceholders = Object.create(null) as Record<string, string>;
    Object.assign(staticPlaceholders, staticVars);
    for (const name of dynamicVarNames) {
      if (dynamicVars[name]) {
        staticPlaceholders[name] = `{{${name}}}`;
      }
    }
    const staticLayer = template ? renderTemplate(template, staticPlaceholders) : "";

    // Render full template with all vars
    const fullRender = template ? renderTemplate(template, allVars) : "";

    // Build append layer
    const combinedAppendParts: string[] = [];
    if (this.outputStyleBody) {
      combinedAppendParts.push(this.outputStyleBody);
    }
    combinedAppendParts.push(...this.appendParts);
    const appendLayer = combinedAppendParts.join("\n\n");

    // Dynamic layer
    const dynamicLayer = Object.entries(dynamicVars)
      .filter(([_, v]) => Boolean(v))
      .map(([k, v]) => `${k}: ${v}`)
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
} = {}): BuiltPrompt {
  const builder = PromptBuilder.create()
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
