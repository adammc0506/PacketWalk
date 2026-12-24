import type { WafCustomRule, WafExclusion, WafMatchVariable, WafOperator, WafTransform } from "./types";

// WAF enum values the simulator knows (Learn azure/templates applicationgatewaywebapplicationfirewallpolicies).
export const WAF_VARIABLES: readonly WafMatchVariable[] = ["RemoteAddr", "RequestMethod", "QueryString", "PostArgs", "RequestUri", "RequestHeaders", "RequestBody", "RequestCookies"];
export const WAF_OPERATORS: readonly WafOperator[] = ["IPMatch", "Equal", "Any", "Contains", "LessThan", "GreaterThan", "LessThanOrEqual", "GreaterThanOrEqual", "BeginsWith", "EndsWith", "Regex", "GeoMatch"];
export const WAF_TRANSFORMS: readonly WafTransform[] = ["Lowercase", "Uppercase", "Trim", "UrlDecode", "UrlEncode", "RemoveNulls", "HtmlEntityDecode"];
export const WAF_ACTIONS: readonly WafCustomRule["action"][] = ["Allow", "Block", "Log"];
export const WAF_EXCLUSION_VARIABLES: readonly WafExclusion["variable"][] = ["RequestArgNames", "RequestHeaderNames", "RequestCookieNames"];
export const WAF_EXCLUSION_OPERATORS: readonly WafExclusion["operator"][] = ["Equals", "StartsWith", "EndsWith", "Contains", "EqualsAny"];

