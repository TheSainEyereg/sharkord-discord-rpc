import js from "@eslint/js";
import react from "@eslint-react/eslint-plugin";
import stylistic from "@stylistic/eslint-plugin";
import { defineConfig } from "eslint/config";
import globals from "globals";
import ts from "typescript-eslint";

const codeFiles = ["**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}"];
const actionStatements = ["if", "for", "while", "do", "switch", "try", "function", "class"];
const variables = ["const", "let"];
const multilineVariables = ["multiline-const", "multiline-let"];

const arrowDeclaration = {
	selector: ":matches(VariableDeclaration:has(> VariableDeclarator[init.type='ArrowFunctionExpression']), ExportNamedDeclaration:has(> VariableDeclaration > VariableDeclarator[init.type='ArrowFunctionExpression']))"
};

const types = ":matches(TSTypeAliasDeclaration, TSInterfaceDeclaration)";

const typeDeclaration = {
	selector: `${types}, :matches(ExportNamedDeclaration, ExportDefaultDeclaration):has(> ${types})`
};

const multilineType = { ...typeDeclaration, lineMode: "multiline" };

const typeDeclarations = [
	typeDeclaration,
	{ selector: "TSEnumDeclaration, ExportNamedDeclaration:has(> TSEnumDeclaration)" }
];

const standaloneExport = {
	selector: "ExportNamedDeclaration[declaration=null], ExportAllDeclaration, ExportDefaultDeclaration[declaration.type='Identifier']"
};

export default defineConfig(
	{ ignores: [".repos/**", ".github/modernize/**", "helper/**", "node_modules/**", "dist/**", "coverage/**"] },
	{ files: codeFiles, extends: [js.configs.recommended] },
	{ files: ["**/*.{ts,mts,cts,tsx}"], extends: ts.configs.recommended },
	{
		files: ["eslint.config.js", "scripts/**/*.ts", "src/server/**/*.ts"],
		languageOptions: { globals: { ...globals.node, Bun: "readonly" } }
	},
	{
		files: ["src/client/**/*.{js,jsx,ts,tsx}"],
		extends: [react.configs["recommended-typescript"]],
		languageOptions: { globals: globals.browser }
	},
	{
		...stylistic.configs.customize({
			indent: "tab",
			quotes: "double",
			semi: true,
			jsx: true,
			arrowParens: true,
			commaDangle: "never"
		}),
		files: codeFiles
	},
	{
		files: codeFiles,
		rules: {
			"no-cond-assign": "off",
			"no-fallthrough": "off",
			"curly": ["error", "multi"],
			"arrow-body-style": ["error", "as-needed"],
			"prefer-arrow-callback": ["error", { allowNamedFunctions: false }],
			"prefer-const": "error",
			"no-var": "error",
			"object-shorthand": ["error", "always"],
			"prefer-template": "error",
			"prefer-destructuring": [
				"warn",
				{
					VariableDeclarator: { array: true, object: true },
					AssignmentExpression: { array: false, object: false }
				},
				{ enforceForRenamedProperties: false }
			],
			"@stylistic/nonblock-statement-body-position": ["error", "below"],
			"@stylistic/implicit-arrow-linebreak": ["error", "below"],
			"@stylistic/brace-style": ["error", "1tbs", { allowSingleLine: false }],
			"@stylistic/indent": ["error", "tab", { SwitchCase: 1 }],
			"@stylistic/member-delimiter-style": ["error", {
				multiline: { delimiter: "semi", requireLast: true },
				singleline: { delimiter: "semi", requireLast: false }
			}],
			"@stylistic/padding-line-between-statements": [
				"error",
				{ blankLine: "always", prev: "import", next: "*" },
				{ blankLine: "any", prev: "import", next: "import" },
				{ blankLine: "always", prev: "*", next: variables },
				{ blankLine: "always", prev: variables, next: "*" },
				{ blankLine: "any", prev: variables, next: variables },
				{ blankLine: "always", prev: "*", next: actionStatements },
				{ blankLine: "always", prev: actionStatements, next: "*" },
				{ blankLine: "always", prev: "*", next: ["return", "throw"] },
				{ blankLine: "always", prev: "*", next: typeDeclarations },
				{ blankLine: "always", prev: typeDeclarations, next: "*" },
				{ blankLine: "any", prev: typeDeclarations, next: typeDeclarations },
				{ blankLine: "always", prev: "*", next: multilineType },
				{ blankLine: "always", prev: multilineType, next: "*" },
				{ blankLine: "always", prev: "*", next: multilineVariables },
				{ blankLine: "always", prev: multilineVariables, next: "*" },
				{ blankLine: "always", prev: "*", next: arrowDeclaration },
				{ blankLine: "always", prev: arrowDeclaration, next: "*" },
				{
					blankLine: "always",
					prev: { selector: "SwitchCase[consequent.length>0]" },
					next: ["case", "default"]
				},
				{ blankLine: "always", prev: "*", next: standaloneExport },
				{ blankLine: "any", prev: standaloneExport, next: standaloneExport }
			]
		}
	}
);
