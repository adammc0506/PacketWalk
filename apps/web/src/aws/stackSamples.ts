// Templates to start a stack from. Data only, so the engine's tests can make each of them.
export interface StackSample { id: string; label: string; name: string; about: string; template: string }

const NETWORK = `AWSTemplateFormatVersion: "2010-09-09"
Description: A VPC with a public subnet and a web server
Parameters:
  VpcCidr:
    Type: String
    Default: 10.20.0.0/16
    AllowedPattern: 10\\.\\d+\\.0\\.0/16
    ConstraintDescription: must look like 10.20.0.0/16
    Description: The addresses of the VPC
Resources:
  Vpc:
    Type: AWS::EC2::VPC
    Properties:
      CidrBlock: !Ref VpcCidr
      EnableDnsHostnames: true
      Tags:
        - { Key: Name, Value: !Sub "\${AWS::StackName}-vpc" }
  InternetGateway:
    Type: AWS::EC2::InternetGateway
  Attachment:
    Type: AWS::EC2::VPCGatewayAttachment
    Properties:
      VpcId: !Ref Vpc
      InternetGatewayId: !Ref InternetGateway
  PublicSubnet:
    Type: AWS::EC2::Subnet
    Properties:
      VpcId: !Ref Vpc
      AvailabilityZone: !Select [0, !GetAZs ""]
      CidrBlock: !Select [0, !Cidr [!GetAtt Vpc.CidrBlock, 4, 8]]
      MapPublicIpOnLaunch: true
      Tags:
        - { Key: Name, Value: !Sub "\${AWS::StackName}-public" }
  Routes:
    Type: AWS::EC2::RouteTable
    Properties:
      VpcId: !Ref Vpc
  ToInternet:
    Type: AWS::EC2::Route
    DependsOn: Attachment
    Properties:
      RouteTableId: !Ref Routes
      DestinationCidrBlock: 0.0.0.0/0
      GatewayId: !Ref InternetGateway
  SubnetRoutes:
    Type: AWS::EC2::SubnetRouteTableAssociation
    Properties:
      SubnetId: !Ref PublicSubnet
      RouteTableId: !Ref Routes
  WebGroup:
    Type: AWS::EC2::SecurityGroup
    Properties:
      GroupDescription: HTTP from anywhere
      VpcId: !Ref Vpc
      SecurityGroupIngress:
        - { IpProtocol: tcp, FromPort: 80, ToPort: 80, CidrIp: 0.0.0.0/0 }
  WebServer:
    Type: AWS::EC2::Instance
    DependsOn: ToInternet
    Properties:
      ImageId: "{{resolve:ssm:/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64}}"
      InstanceType: t3.micro
      SubnetId: !Ref PublicSubnet
      SecurityGroupIds: [!Ref WebGroup]
      Tags:
        - { Key: Name, Value: !Sub "\${AWS::StackName}-web" }
Outputs:
  VpcId:
    Description: The VPC
    Value: !Ref Vpc
  WebAddress:
    Description: The web server's public address
    Value: !GetAtt WebServer.PublicIp
`;

const FAILS = `AWSTemplateFormatVersion: "2010-09-09"
Description: A VPC with two subnets, one of them with a mistake
Resources:
  Vpc:
    Type: AWS::EC2::VPC
    Properties:
      CidrBlock: 10.30.0.0/16
  AppSubnet:
    Type: AWS::EC2::Subnet
    Properties:
      VpcId: !Ref Vpc
      CidrBlock: 10.30.1.0/24
  DataSubnet:
    Type: AWS::EC2::Subnet
    Properties:
      VpcId: !Ref Vpc
      # The mistake: this block isn't in the VPC's 10.30.0.0/16.
      CidrBlock: 10.31.2.0/24
`;

const EXISTING = `AWSTemplateFormatVersion: "2010-09-09"
Description: A security group in a VPC you have already, and a bucket that outlives the stack
Parameters:
  VpcId:
    Type: AWS::EC2::VPC::Id
    Description: The VPC for the security group
Resources:
  WebGroup:
    Type: AWS::EC2::SecurityGroup
    Properties:
      GroupDescription: HTTPS from anywhere
      VpcId: !Ref VpcId
      SecurityGroupIngress:
        - { IpProtocol: tcp, FromPort: 443, ToPort: 443, CidrIp: 0.0.0.0/0 }
  Logs:
    Type: AWS::S3::Bucket
    DeletionPolicy: Retain
Outputs:
  BucketName:
    Value: !Ref Logs
`;

export const STACK_SAMPLES: StackSample[] = [
  { id: "network", label: "A VPC with a web server", name: "web", about: "Everything a public web server needs, with a parameter and two outputs.", template: NETWORK },
  { id: "fails", label: "One that fails", name: "broken", about: "One subnet has a mistake. See what's left of the others.", template: FAILS },
  { id: "existing", label: "For a VPC you have", name: "extras", about: "Asks which VPC. Delete the stack afterwards, and the bucket is still there.", template: EXISTING },
];
