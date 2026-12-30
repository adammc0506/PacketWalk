// AWS networking: pure functions only, every rule cited from docs.aws.amazon.com. Use it as `aws.something`, because names such
// as Subnet and RouteTable exist in Azure too. Nothing here may import from src/azure.
export * from "./topology";
export * from "./errors";
export * from "./cidr";
export * from "./routes";
export * from "./vpc";
export * from "./routeActions";
export * from "./internetGateways";
export * from "./natGateways";
export * from "./peering";
export * from "./transitGateways";
export * from "./resourceShares";
export * from "./vpn";
export * from "./directConnect";
export * from "./services";
export * from "./vpcEndpoints";
export * from "./interfaceEndpoints";
export * from "./buckets";
export * from "./instances";
export * from "./elasticIps";
export { QUOTAS, tagProblem } from "./common";
export * from "./rules";
export * from "./securityGroups";
export * from "./networkAcls";
export * from "./prefixLists";
export * from "./hostedZones";
export * from "./resolver";
export * from "./dns";
export * from "./loadBalancers";
export * from "./loadBalancing";
export * from "./waf";
export * from "./wafInspection";
export * from "./cloudfront";
export * from "./networkFirewall";
export * from "./firewallInspection";
export * from "./edge";
export * from "./accounts";
export * from "./organizations";
export * from "./iam";
export * from "./iamRoles";
export { AWS_MANAGED_POLICIES, type AwsManagedPolicy } from "./iamManaged";
export { CONDITION_KEYS, CONDITION_OPERATORS, evaluatePolicies, policyDocumentProblem, resourceMatches, actionMatches, listOf, type IamDecision, type IamDocument, type IamRequest, type IamPrincipal, type IamStatement, type NamedPolicy } from "./iamPolicies";
export { organizationArn, regionOf, tagsOfArn } from "./iamActions";
export { EPHEMERAL_PORTS, INTERNET, INTERNET_CLIENT_IP, portEdges, sourceSubnet, walk, type AwsStepKind, type AwsTrace, type AwsTraceStep, type AwsWalkRequest, type ExplanationCode } from "./walk";
export * from "./reachability";
export * from "./terminal";
export { exportedOrganization, IMAGE_PARAMETERS, INSTANCE_TYPE } from "./exportCommon";
export * from "./cloudformation";
export { EDGE_FILE } from "./exportCommon";
export * from "./terraform";
export { type ImportIssue, type ImportResult } from "./deployment";
export { IMPORTED_TYPES, parseCloudFormation } from "./cloudformationImport";
export {
  createStack, deleteStack, isDeleted, previewTemplate, setTerminationProtection, stackId, STACK_LIMITS,
  type CreateStackInput, type DeleteStackInput, type ParameterInfo, type TemplateInput, type TemplatePreview,
} from "./stacks";
export { canUpdate, createChangeSet, createNewStackChangeSet, deleteChangeSet, executeChangeSet, replacementOf, updateStack, type CreateChangeSetInput, type UpdateStackInput } from "./changeSets";
export * from "./drift";
export { BRANCH, createRepository, deleteRepository, repositoryByName, updateRepository, REPOSITORY_LIMITS, type FileInput } from "./codeCommit";
export {
  answerApproval, createPipeline, deletePipeline, latestIn, mayUseArtifacts, pipelineRolePolicy, PIPELINE_LIMITS, putFile, retryProblem, retryStage, standardSettings, standardStages, startPipeline, stopExecution, structureProblem, updatePipeline, waitsFor,
  type ApprovalInput, type PipelineInput, type StandardPipeline,
} from "./codePipeline";
export { exportedPipelines } from "./pipelineTemplates";
export { CLOUDFORMATION, CODEPIPELINE, roleByArn, trustsService } from "./serviceRoles";
export { IMPORTED_RESOURCES, parseTerraform } from "./terraformImport";
export { TERRAFORM_FUNCTIONS } from "./terraformConfig";
