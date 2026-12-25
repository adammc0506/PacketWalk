// AWS networking: pure functions only, every rule cited from docs.aws.amazon.com. Use it as `aws.something`, because names such
// as Subnet and RouteTable exist in Azure too. Nothing here may import from src/azure.
export * from "./topology";
export * from "./errors";
export * from "./cidr";
export * from "./routes";
export * from "./vpc";
