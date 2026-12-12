import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

export default defineMcpClientConnection({
  url: "https://mcp.linear.app/mcp/readonly",
  description: "Linear workspace: issues, projects, cycles, and comments.",
  auth: connect("linear"),
});
