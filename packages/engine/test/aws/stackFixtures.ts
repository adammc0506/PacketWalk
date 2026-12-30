// A template with many kinds of resources, for the tests of stacks.
export const OTHERS = `
Resources:
  Vpc: { Type: AWS::EC2::VPC, Properties: { CidrBlock: 10.0.0.0/16 } }
  More: { Type: AWS::EC2::VPCCidrBlock, Properties: { VpcId: !Ref Vpc, CidrBlock: 10.1.0.0/16 } }
  SubnetA: { Type: AWS::EC2::Subnet, DependsOn: More, Properties: { VpcId: !Ref Vpc, CidrBlock: 10.1.1.0/24, AvailabilityZone: eu-west-2a } }
  SubnetB: { Type: AWS::EC2::Subnet, Properties: { VpcId: !Ref Vpc, CidrBlock: 10.0.2.0/24, AvailabilityZone: eu-west-2b } }
  Igw: { Type: AWS::EC2::InternetGateway }
  Attachment: { Type: AWS::EC2::VPCGatewayAttachment, Properties: { VpcId: !Ref Vpc, InternetGatewayId: !Ref Igw } }
  EdgeTable: { Type: AWS::EC2::RouteTable, Properties: { VpcId: !Ref Vpc } }
  Edge: { Type: AWS::EC2::GatewayRouteTableAssociation, DependsOn: Attachment, Properties: { GatewayId: !Ref Igw, RouteTableId: !Ref EdgeTable } }
  Offices: { Type: AWS::EC2::PrefixList, Properties: { PrefixListName: offices, AddressFamily: IPv4, MaxEntries: 2, Entries: [{ Cidr: 198.51.100.0/24 }] } }
  Web: { Type: AWS::EC2::SecurityGroup, Properties: { GroupDescription: web, VpcId: !Ref Vpc } }
  In: { Type: AWS::EC2::SecurityGroupIngress, Properties: { GroupId: !Ref Web, IpProtocol: tcp, FromPort: 80, ToPort: 80, SourcePrefixListId: !Ref Offices } }
  Out: { Type: AWS::EC2::SecurityGroupEgress, Properties: { GroupId: !Ref Web, IpProtocol: tcp, FromPort: 80, ToPort: 80, DestinationSecurityGroupId: !Ref Web } }
  Options: { Type: AWS::EC2::DHCPOptions, Properties: { DomainName: corp.example, DomainNameServers: [AmazonProvidedDNS] } }
  UseOptions: { Type: AWS::EC2::VPCDHCPOptionsAssociation, Properties: { VpcId: !Ref Vpc, DhcpOptionsId: !Ref Options } }
  Address: { Type: AWS::EC2::EIP, DependsOn: Attachment, Properties: { InstanceId: !Ref Server } }
  Server: { Type: AWS::EC2::Instance, Properties: { ImageId: ami-ubuntu, SubnetId: !Ref SubnetB, SecurityGroupIds: [!Ref Web] } }
  Targets: { Type: AWS::ElasticLoadBalancingV2::TargetGroup, Properties: { VpcId: !Ref Vpc, Protocol: HTTP, Port: 80, Targets: [{ Id: !Ref Server }] } }
  Balancer: { Type: AWS::ElasticLoadBalancingV2::LoadBalancer, DependsOn: Attachment, Properties: { Subnets: [!Ref SubnetA, !Ref SubnetB], SecurityGroups: [!Ref Web] } }
  Listener: { Type: AWS::ElasticLoadBalancingV2::Listener, Properties: { LoadBalancerArn: !Ref Balancer, Protocol: HTTP, Port: 80, DefaultActions: [{ Type: forward, TargetGroupArn: !Ref Targets }] } }
  Rule: { Type: AWS::ElasticLoadBalancingV2::ListenerRule, Properties: { ListenerArn: !Ref Listener, Priority: 1, Conditions: [{ Field: path-pattern, Values: ["/old"] }], Actions: [{ Type: fixed-response, FixedResponseConfig: { StatusCode: "404", ContentType: text/plain } }] } }
  Blocked: { Type: AWS::WAFv2::IPSet, Properties: { Name: blocked, Scope: REGIONAL, IPAddressVersion: IPV4, Addresses: [203.0.113.0/24] } }
  Acl: { Type: AWS::WAFv2::WebACL, Properties: { Name: acl, Scope: REGIONAL, DefaultAction: { Allow: {} }, VisibilityConfig: {}, Rules: [{ Name: block, Priority: 0, Action: { Block: {} }, VisibilityConfig: {}, Statement: { IPSetReferenceStatement: { Arn: !GetAtt Blocked.Arn } } }] } }
  UseAcl: { Type: AWS::WAFv2::WebACLAssociation, Properties: { ResourceArn: !Ref Balancer, WebACLArn: !GetAtt Acl.Arn } }
  Files: { Type: AWS::S3::Bucket }
  Access: { Type: AWS::CloudFront::OriginAccessControl, Properties: { OriginAccessControlConfig: { Name: files, OriginAccessControlOriginType: s3, SigningBehavior: always, SigningProtocol: sigv4 } } }
  Site: { Type: AWS::CloudFront::Distribution, Properties: { DistributionConfig: { Enabled: true, Origins: [{ Id: files, DomainName: !GetAtt Files.RegionalDomainName, OriginAccessControlId: !GetAtt Access.Id, S3OriginConfig: { OriginAccessIdentity: "" } }], DefaultCacheBehavior: { TargetOriginId: files, ViewerProtocolPolicy: redirect-to-https, AllowedMethods: [GET, HEAD], CachePolicyId: 4135ea2d-6df8-44a3-9df3-4b5a84be39ad } } } }
  Readers:
    Type: AWS::S3::BucketPolicy
    Properties:
      Bucket: !Ref Files
      PolicyDocument: { Version: "2012-10-17", Statement: [{ Effect: Allow, Principal: { Service: cloudfront.amazonaws.com }, Action: "s3:GetObject", Resource: !Sub "\${Files.Arn}/*", Condition: { StringEquals: { "AWS:SourceArn": !Sub "arn:aws:cloudfront::\${AWS::AccountId}:distribution/\${Site}" } } }] }
  Zone: { Type: AWS::Route53::HostedZone, Properties: { Name: corp.internal, VPCs: [{ VPCId: !Ref Vpc, VPCRegion: eu-west-2 }] } }
  Record: { Type: AWS::Route53::RecordSet, Properties: { HostedZoneId: !Ref Zone, Name: Web.corp.internal., Type: A, TTL: 60, ResourceRecords: [!GetAtt Server.PrivateIp] } }
  Policy: { Type: AWS::IAM::ManagedPolicy, Properties: { PolicyDocument: { Version: "2012-10-17", Statement: [{ Effect: Allow, Action: "s3:GetObject", Resource: "*" }] } } }
  Reader: { Type: AWS::IAM::Role, Properties: { AssumeRolePolicyDocument: { Version: "2012-10-17", Statement: [{ Effect: Allow, Principal: { AWS: !Ref "AWS::AccountId" }, Action: "sts:AssumeRole" }] }, ManagedPolicyArns: [!Ref Policy] } }
`;
