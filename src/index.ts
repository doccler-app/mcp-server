#!/usr/bin/env node

/**
 * Doccler MCP Server
 * 
 * This server allows IDEs (VS Code, Cursor, TRAE, etc.) to connect to Doccler
 * and interact with documentation in two main ways:
 * 
 * 1. Query documentation as a single source of truth for development
 * 2. Create, search, and generate documentation via AI
 * 
 * Transport: stdio (standard for IDE integrations)
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createRequire } from 'module';

// Get version from package.json dynamically
const require = createRequire(import.meta.url);
const packageJson = require('../package.json');

// Server info
const SERVER_NAME = 'doccler-mcp-server';
const SERVER_VERSION = packageJson.version || '1.0.0';

// API Configuration - will be overridden by environment variables
const DOCCLER_API_BASE = process.env.DOCCLER_API_URL || 'https://doccler.app/api';
const DOCCLER_API_KEY = process.env.DOCCLER_API_KEY || '';

// TypeScript interfaces for API responses
interface DocclerDocument {
    id: string;
    title: string;
    slug: string;
    content?: string;
    markdown?: string;
    published: boolean;
    created_at: string;
    updated_at: string;
}

interface DocumentsResponse {
    documents: DocclerDocument[];
}

interface CreateDocResponse {
    success: boolean;
    document: DocclerDocument;
    slug: string;
}

interface GenerateDocResponse {
    documentation?: string;
    content?: string;
}

interface ErrorResponse {
    error?: string;
}

/**
 * Logger utility - sends logs to stderr (where MCP logs go)
 * Use DEBUG=1 environment variable to enable verbose logging
 */
const DEBUG = process.env.DEBUG === '1' || process.env.DEBUG === 'true';

function log(level: 'info' | 'warn' | 'error' | 'debug', message: string, data?: Record<string, unknown>) {
    if (level === 'debug' && !DEBUG) return;

    const timestamp = new Date().toISOString();
    const logLine = JSON.stringify({
        timestamp,
        level,
        server: SERVER_NAME,
        version: SERVER_VERSION,
        message,
        ...data
    });

    // MCP uses stderr for logging
    console.error(logLine);
}

/**
 * Helper to make authenticated API requests to Doccler
 */
async function docclerRequest(
    endpoint: string,
    options: RequestInit = {}
): Promise<Response> {
    const url = `${DOCCLER_API_BASE}${endpoint}`;
    const method = options.method || 'GET';
    const startTime = Date.now();

    log('debug', `API Request: ${method} ${endpoint}`, { url });

    try {
        const response = await fetch(url, {
            ...options,
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${DOCCLER_API_KEY}`,
                ...options.headers,
            },
        });

        const duration = Date.now() - startTime;
        log('debug', `API Response: ${response.status}`, {
            endpoint,
            method,
            status: response.status,
            duration_ms: duration
        });

        if (duration > 5000) {
            log('warn', `Slow API request detected`, {
                endpoint,
                method,
                duration_ms: duration
            });
        }

        return response;
    } catch (error) {
        const duration = Date.now() - startTime;
        log('error', `API Request failed: ${error instanceof Error ? error.message : 'Unknown error'}`, {
            endpoint,
            method,
            duration_ms: duration,
            error: error instanceof Error ? error.message : String(error)
        });
        throw error;
    }
}

// Extract base URL for public links (remove /api)
const DOCCLER_BASE_URL = DOCCLER_API_BASE.replace(/\/api$/, '');

/**
 * Build a public document URL
 * Format: https://doccler.com/docs/{username}/{slug}
 * Since we don't know the username, we use the dashboard URL
 */
function getDocumentUrl(slug: string): string {
    return `${DOCCLER_BASE_URL}/pt/editor/${slug}`;
}

/**
 * Build a public docs URL (for published docs)
 */
function getPublicDocUrl(slug: string, username?: string): string {
    if (username) {
        return `${DOCCLER_BASE_URL}/pt/docs/${username}/${slug}`;
    }
    return `${DOCCLER_BASE_URL}/pt/editor/${slug}`;
}

/**
 * Standard error response builder
 */
function errorResponse(message: string, details?: string) {
    const text = details
        ? `❌ ${message}\n\n📋 Detalhes: ${details}`
        : `❌ ${message}`;

    return {
        content: [{ type: 'text' as const, text }],
    };
}

/**
 * Standard success response builder
 */
function successResponse(message: string) {
    return {
        content: [{ type: 'text' as const, text: message }],
    };
}

/**
 * Initialize and run the MCP server
 */
async function main() {
    log('info', 'Starting Doccler MCP Server', {
        api_base: DOCCLER_API_BASE,
        api_key_configured: !!DOCCLER_API_KEY,
        debug_mode: DEBUG
    });

    // Create MCP Server instance
    const server = new McpServer({
        name: SERVER_NAME,
        version: SERVER_VERSION,
    });

    // ============================================
    // TOOL: hello_doccler
    // A simple hello world tool to verify the connection
    // ============================================
    server.tool(
        'hello_doccler',
        'Say hello to Doccler and verify the connection is working',
        {
            name: z.string().optional().describe('Optional name to personalize the greeting'),
        },
        async (args) => {
            const name = args.name || 'Developer';
            const timestamp = new Date().toISOString();

            const greeting = [
                `👋 Hello, ${name}!`,
                '',
                '🚀 Welcome to Doccler MCP Server!',
                '',
                'I am your documentation assistant. I can help you:',
                '• Search your documentation',
                '• Create new documentation',
                '• Generate documentation with AI',
                '',
                `📡 Server: ${SERVER_NAME} v${SERVER_VERSION}`,
                `🕐 Time: ${timestamp}`,
                `🔗 API: ${DOCCLER_API_BASE}`,
                '',
                DOCCLER_API_KEY ? '✅ API Key configured' : '⚠️ No API Key configured - set DOCCLER_API_KEY environment variable',
            ].join('\n');

            return {
                content: [
                    {
                        type: 'text' as const,
                        text: greeting,
                    },
                ],
            };
        }
    );

    // ============================================
    // TOOL: search_docs
    // Search documentation by query
    // ============================================
    server.tool(
        'search_docs',
        'Search your Doccler documentation by keyword or semantic query',
        {
            query: z.string().describe('Search query to find relevant documentation'),
            limit: z.number().optional().default(5).describe('Maximum number of results to return'),
        },
        async (args) => {
            if (!DOCCLER_API_KEY) {
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: '❌ Error: DOCCLER_API_KEY not configured. Please set the environment variable.',
                        },
                    ],
                };
            }

            try {
                const response = await docclerRequest(
                    `/documents/search?q=${encodeURIComponent(args.query)}&limit=${args.limit}`
                );

                if (!response.ok) {
                    throw new Error(`API Error: ${response.status} ${response.statusText}`);
                }

                const data = await response.json() as DocumentsResponse;

                if (!data.documents || data.documents.length === 0) {
                    return {
                        content: [
                            {
                                type: 'text' as const,
                                text: `🔍 No documentation found for: "${args.query}"`,
                            },
                        ],
                    };
                }

                const results = data.documents.map((doc: any, i: number) =>
                    `${i + 1}. **${doc.title}**\n   Slug: ${doc.slug}\n   Preview: ${doc.content?.slice(0, 150)}...`
                ).join('\n\n');

                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: `🔍 Found ${data.documents.length} results for "${args.query}":\n\n${results}`,
                        },
                    ],
                };
            } catch (error) {
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: `❌ Error searching documentation: ${error instanceof Error ? error.message : 'Unknown error'}`,
                        },
                    ],
                };
            }
        }
    );

    // ============================================
    // TOOL: create_doc
    // Create or update documentation
    // ============================================
    server.tool(
        'create_doc',
        'Create new documentation in Doccler. Use list_spaces first to see available spaces.',
        {
            title: z.string().describe('Title of the documentation'),
            content: z.string().describe('Content in Markdown format'),
            space: z.string().optional().describe('Space/category to organize the doc (e.g., "API", "Guides", "Setup"). Leave empty for uncategorized.'),
            published: z.boolean().optional().default(false).describe('Whether to publish immediately'),
        },
        async (args) => {
            if (!DOCCLER_API_KEY) {
                return errorResponse(
                    'DOCCLER_API_KEY não configurada',
                    'Configure a variável de ambiente DOCCLER_API_KEY na sua IDE.'
                );
            }

            try {
                // First, get existing spaces for context
                let availableSpaces: string[] = [];
                try {
                    const spacesResponse = await docclerRequest('/documents');
                    if (spacesResponse.ok) {
                        const spacesData = await spacesResponse.json() as DocumentsResponse;
                        const spaces = new Set<string>();
                        spacesData.documents?.forEach(doc => {
                            const docAny = doc as any;
                            if (docAny.space) {
                                spaces.add(docAny.space);
                            }
                        });
                        availableSpaces = Array.from(spaces).slice(0, 5);
                    }
                } catch {
                    // Ignore errors fetching spaces
                }

                const response = await docclerRequest('/documents', {
                    method: 'POST',
                    body: JSON.stringify({
                        title: args.title,
                        markdown: args.content,
                        content: args.content,
                        space: args.space || null,
                        published: args.published,
                    }),
                });

                if (!response.ok) {
                    const errorData = await response.json().catch(() => ({})) as ErrorResponse;
                    throw new Error(errorData.error || `API Error: ${response.status}`);
                }

                const data = await response.json() as CreateDocResponse;
                const editorUrl = getDocumentUrl(data.slug);

                const responseLines = [
                    `✅ Documentação criada com sucesso!`,
                    '',
                    `📄 Título: ${args.title}`,
                    `🔗 Slug: ${data.slug}`,
                    args.space ? `📁 Espaço: ${args.space}` : '',
                    `📊 Status: ${args.published ? '🟢 Publicado' : '🟡 Rascunho'}`,
                    '',
                    `📝 Editar: ${editorUrl}`,
                    args.published ? `🌐 Ver publicado: ${DOCCLER_BASE_URL}/pt/docs/[username]/${data.slug}` : '',
                ];

                // Add space suggestions if doc was created without a space
                if (!args.space && availableSpaces.length > 0) {
                    responseLines.push('');
                    responseLines.push('💡 Dica: Você pode organizar este documento em um espaço.');
                    responseLines.push(`📂 Espaços disponíveis: ${availableSpaces.join(', ')}`);
                }

                return successResponse(responseLines.filter(Boolean).join('\n'));

            } catch (error) {
                return errorResponse(
                    'Erro ao criar documentação',
                    error instanceof Error ? error.message : 'Erro desconhecido'
                );
            }
        }
    );

    // ============================================
    // TOOL: generate_doc
    // Generate documentation from code using AI
    // ============================================
    server.tool(
        'generate_doc',
        'Analyze code and generate documentation using AI',
        {
            code: z.string().describe('The code to analyze and document'),
            language: z.string().optional().describe('Programming language of the code'),
            style: z.enum(['technical', 'tutorial', 'reference']).optional().default('technical').describe('Documentation style'),
        },
        async (args) => {
            if (!DOCCLER_API_KEY) {
                return errorResponse(
                    'DOCCLER_API_KEY não configurada',
                    'Configure a variável de ambiente na sua IDE.'
                );
            }

            try {
                const response = await docclerRequest('/ai/generate-doc', {
                    method: 'POST',
                    body: JSON.stringify({
                        code: args.code,
                        language: args.language,
                        style: args.style,
                    }),
                });

                if (!response.ok) {
                    const errorData = await response.json().catch(() => ({})) as ErrorResponse;
                    throw new Error(errorData.error || `API Error: ${response.status}`);
                }

                const data = await response.json() as GenerateDocResponse;
                const documentation = data.documentation || data.content || '';

                return successResponse([
                    `📝 Documentação Gerada (estilo ${args.style}):`,
                    '',
                    documentation,
                    '',
                    '---',
                    '💡 Dica: Use a ferramenta create_doc para salvar esta documentação no Doccler.',
                ].join('\n'));

            } catch (error) {
                return errorResponse(
                    'Erro ao gerar documentação',
                    error instanceof Error ? error.message : 'Erro desconhecido'
                );
            }
        }
    );

    // ============================================
    // TOOL: publish_doc
    // Publish or unpublish a document
    // ============================================
    server.tool(
        'publish_doc',
        'Publish or unpublish a Doccler document',
        {
            slug: z.string().describe('The slug (URL identifier) of the document'),
            publish: z.boolean().describe('true to publish, false to unpublish'),
        },
        async (args) => {
            if (!DOCCLER_API_KEY) {
                return errorResponse(
                    'DOCCLER_API_KEY não configurada',
                    'Configure a variável de ambiente na sua IDE.'
                );
            }

            try {
                // First, get the document to find its ID
                const searchResponse = await docclerRequest(`/documents/search?q=${encodeURIComponent(args.slug)}&limit=1`);

                if (!searchResponse.ok) {
                    throw new Error('Documento não encontrado');
                }

                const searchData = await searchResponse.json() as { documents: DocclerDocument[] };
                const doc = searchData.documents?.find(d => d.slug === args.slug);

                if (!doc) {
                    return errorResponse(
                        'Documento não encontrado',
                        `Nenhum documento com slug "${args.slug}" foi encontrado.`
                    );
                }

                // Update the document's published status
                const updateResponse = await docclerRequest(`/documents/${doc.id}`, {
                    method: 'PUT',
                    body: JSON.stringify({ published: args.publish }),
                });

                if (!updateResponse.ok) {
                    const errorData = await updateResponse.json().catch(() => ({})) as ErrorResponse;
                    throw new Error(errorData.error || 'Erro ao atualizar documento');
                }

                const status = args.publish ? '🟢 Publicado' : '🟡 Rascunho';
                const action = args.publish ? 'publicado' : 'despublicado';

                return successResponse([
                    `✅ Documento ${action} com sucesso!`,
                    '',
                    `📄 Título: ${doc.title}`,
                    `🔗 Slug: ${doc.slug}`,
                    `📊 Novo status: ${status}`,
                    '',
                    `📝 Editar: ${getDocumentUrl(doc.slug)}`,
                ].join('\n'));

            } catch (error) {
                return errorResponse(
                    'Erro ao alterar status do documento',
                    error instanceof Error ? error.message : 'Erro desconhecido'
                );
            }
        }
    );

    // ============================================
    // TOOL: list_spaces
    // List all spaces (document categories)
    // ============================================
    server.tool(
        'list_spaces',
        'List all available spaces (document categories) in Doccler',
        {},
        async () => {
            if (!DOCCLER_API_KEY) {
                return errorResponse(
                    'DOCCLER_API_KEY não configurada',
                    'Configure a variável de ambiente na sua IDE.'
                );
            }

            try {
                const response = await docclerRequest('/documents');

                if (!response.ok) {
                    throw new Error(`API Error: ${response.status}`);
                }

                const data = await response.json() as DocumentsResponse;

                // Extract unique spaces from documents
                const spaces = new Set<string>();
                data.documents?.forEach(doc => {
                    const docAny = doc as any;
                    if (docAny.space) {
                        spaces.add(docAny.space);
                    }
                });

                if (spaces.size === 0) {
                    return successResponse([
                        '📁 Nenhum espaço encontrado.',
                        '',
                        'Os espaços são criados automaticamente quando você atribui um documento a um espaço.',
                        'Use a ferramenta create_doc com o parâmetro space para criar um novo espaço.',
                    ].join('\n'));
                }

                const spaceList = Array.from(spaces)
                    .map(s => `📂 ${s}`)
                    .join('\n');

                return successResponse([
                    `📁 Espaços Disponíveis (${spaces.size}):`,
                    '',
                    spaceList,
                ].join('\n'));

            } catch (error) {
                return errorResponse(
                    'Erro ao listar espaços',
                    error instanceof Error ? error.message : 'Erro desconhecido'
                );
            }
        }
    );

    // ============================================
    // TOOL: get_doc
    // Get a specific document by slug
    // ============================================
    server.tool(
        'get_doc',
        'Get the content of a specific Doccler document',
        {
            slug: z.string().describe('The slug (URL identifier) of the document'),
        },
        async (args) => {
            if (!DOCCLER_API_KEY) {
                return errorResponse(
                    'DOCCLER_API_KEY não configurada',
                    'Configure a variável de ambiente na sua IDE.'
                );
            }

            try {
                const response = await docclerRequest(`/documents/search?q=${encodeURIComponent(args.slug)}&limit=10`);

                if (!response.ok) {
                    throw new Error(`API Error: ${response.status}`);
                }

                const data = await response.json() as { documents: DocclerDocument[] };
                const doc = data.documents?.find(d => d.slug === args.slug);

                if (!doc) {
                    return errorResponse(
                        'Documento não encontrado',
                        `Nenhum documento com slug "${args.slug}" foi encontrado.`
                    );
                }

                const docAny = doc as any;
                const content = doc.markdown || doc.content || '(Documento sem conteúdo)';

                return successResponse([
                    `📄 ${doc.title}`,
                    '',
                    `🔗 Slug: ${doc.slug}`,
                    `📊 Status: ${doc.published ? '🟢 Publicado' : '🟡 Rascunho'}`,
                    docAny.space ? `📁 Espaço: ${docAny.space}` : '',
                    `📝 Última atualização: ${new Date(doc.updated_at).toLocaleString('pt-BR')}`,
                    '',
                    '---',
                    '',
                    content,
                    '',
                    '---',
                    `📝 Editar: ${getDocumentUrl(doc.slug)}`,
                ].filter(Boolean).join('\n'));

            } catch (error) {
                return errorResponse(
                    'Erro ao buscar documento',
                    error instanceof Error ? error.message : 'Erro desconhecido'
                );
            }
        }
    );


    // ============================================
    // RESOURCE: docs://list
    // List all available documentation
    // ============================================
    server.resource(
        'docs://list',
        'List all your Doccler documentation',
        async (uri) => {
            if (!DOCCLER_API_KEY) {
                return {
                    contents: [
                        {
                            uri: uri.href,
                            mimeType: 'text/plain',
                            text: 'Error: DOCCLER_API_KEY not configured',
                        },
                    ],
                };
            }

            try {
                const response = await docclerRequest('/documents');

                if (!response.ok) {
                    throw new Error(`API Error: ${response.status}`);
                }

                const data = await response.json() as DocumentsResponse;

                const docList = data.documents?.map((doc: any) =>
                    `- ${doc.title} (${doc.slug}) - ${doc.published ? 'Published' : 'Draft'}`
                ).join('\n') || 'No documents found';

                return {
                    contents: [
                        {
                            uri: uri.href,
                            mimeType: 'text/plain',
                            text: `📚 Your Doccler Documentation:\n\n${docList}`,
                        },
                    ],
                };
            } catch (error) {
                return {
                    contents: [
                        {
                            uri: uri.href,
                            mimeType: 'text/plain',
                            text: `Error: ${error instanceof Error ? error.message : 'Unknown error'}`,
                        },
                    ],
                };
            }
        }
    );

    // ============================================
    // PROMPT: document_code
    // Pre-built prompt for documenting code
    // ============================================
    server.prompt(
        'document_code',
        'Generate comprehensive documentation for code',
        {
            code: z.string().describe('The code to document'),
            language: z.string().optional().describe('Programming language'),
        },
        async (args) => {
            return {
                messages: [
                    {
                        role: 'user' as const,
                        content: {
                            type: 'text' as const,
                            text: [
                                'Please analyze and document the following code:',
                                '',
                                `\`\`\`${args.language || ''}`,
                                args.code,
                                '```',
                                '',
                                'Generate comprehensive documentation that includes:',
                                '1. Overview of what the code does',
                                '2. Function/method descriptions with parameters and return values',
                                '3. Usage examples',
                                '4. Any important notes or warnings',
                            ].join('\n'),
                        },
                    },
                ],
            };
        }
    );

    // Connect transport and start server
    const transport = new StdioServerTransport();

    log('info', 'Connecting to transport...');

    await server.connect(transport);

    log('info', 'Server connected and ready!');
}

// Run the server
main().catch((error) => {
    log('error', 'Fatal error starting server', {
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined
    });
    process.exit(1);
});
