---
date: 2026-12-10
slug: release-mcp-server-v040
categories:
  - Release notes
authors:
  - Akshay Iyyadurai Balasundaram
---

# Release Perses MCP Server v0.4.0

Perses MCP Server v0.4.0 is out, and it is our most exciting release so far. The server now supports
[MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview): when you ask an agent about your metrics, it can
show you real Perses panels right in the chat. You can hover them, zoom in, change the time range and refresh them,
like on a Perses dashboard.

<!-- more -->

In the video below, we ask VS Code with GitHub Copilot, then Claude Desktop, which services kept a laptop busy
overnight. Both answer with Perses panels, and the panels query the data again when we change their time range.

<video controls poster="/assets/images/blog/mcp-server-v040/poster.png">
  <source src="/assets/images/blog/mcp-server-v040/perses-mcp-server-v040-demo.mp4" type="video/mp4">
  Your browser does not support the video tag.
</video>

## What are MCP Apps?

MCP Apps is an official extension of the Model Context Protocol. A tool can come with an HTML view, and the MCP client
displays this view inside the conversation, in a sandboxed iframe. The view can call the tools of the MCP server to
load its data.

Many MCP clients support MCP Apps, including Claude (web and Desktop), VS Code with GitHub Copilot, ChatGPT,
Microsoft 365 Copilot and Goose. The [client matrix](https://modelcontextprotocol.io/extensions/client-matrix) lists
all of them.

## Perses panels in the chat

The new tool `perses_render_panels` shows the result of Prometheus queries as Perses panels: time series, bar charts,
stats, gauges, tables and more. It works with any Prometheus-compatible datasource, such as Thanos or VictoriaMetrics.
The agent also gets statistics of each series (minimum, maximum, average, last value), so in the clients that don't
support MCP Apps, it can still answer with the same data, without the panels.

The panels are built with the panel plugins of Perses, and they load their data through the MCP server and the Perses
datasource proxy. The view doesn't connect to Prometheus itself, and your datasource credentials stay in Perses.

When you change the time range, only the panels query the data again: the agent isn't involved. In the clients that
support it, the view then tells the agent the new time range, so you can keep asking about what you see.

In this release, the panels show Prometheus metrics. The view isn't tied to Prometheus: it uses the same panel plugins
as Perses, so we plan to add panels for other data, such as logs and traces, in the next releases. Follow
[#155](https://github.com/perses/mcp-server/issues/155) to see the progress.

## Perses panels in any agent

The panels are not tied to a specific MCP client. Any agent or chat application that supports MCP Apps can display
them, including the one you build yourself: it doesn't need any code specific to Perses.

If you are building an agent, you can add MCP Apps support with
[`@mcp-ui/client`](https://github.com/MCP-UI-Org/mcp-ui) for React, or with the
[App Bridge](https://apps.extensions.modelcontextprotocol.io/api/modules/app-bridge.html) of the MCP Apps SDK. Perses
panels then work in your agent like in the clients above.

## Try it

1. [Install](/docs/mcp-server/v0.4/installation/) Perses MCP Server v0.4.0. The released binaries and images include
   the panels; to build the server from the sources, install `npm` first.
2. [Add it to your MCP client](/docs/mcp-server/v0.4/clients/).
3. Ask a question about your metrics, and ask for a Perses chart, for example: "Which pods in my cluster use the
   most CPU and memory? Show me Perses charts." Without "Perses", some agents draw their own chart instead.

The [MCP Apps guide](/docs/mcp-server/v0.4/mcp-apps/) describes the supported panels and how to troubleshoot them.

## Loki tools

v0.4.0 also adds three read-only tools for Loki datasources, in the new `loki` resource:

| Tool | What it does |
|---|---|
| `perses_list_loki_label_names` | List the stream label names |
| `perses_list_loki_label_values` | List the values of a stream label |
| `perses_top_loki_streams` | Rank the streams by number of log entries |

Like the Prometheus tools, they go through the Perses datasource proxy. See the
[Loki tools](/docs/mcp-server/v0.4/tools/#loki) for the details.

> [!IMPORTANT]
> If you restrict the tools with [`resources`](/docs/mcp-server/v0.4/configuration/#resources), add `loki` to your
> configuration to use the Loki tools.

For the complete list of changes, check the
[release notes](https://github.com/perses/mcp-server/releases/tag/v0.4.0). If you have feedback, please open an issue
in the [Perses MCP Server repository](https://github.com/perses/mcp-server/issues).
