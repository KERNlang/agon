/** Everything that Agon adds to a build comes in through these files, so the project itself stays as it is. */
export const PROPS_FILE = 'agon.props';
export const TARGETS_FILE = 'agon.targets';
export const FRIEND_FILE = 'agon_friend.cs';
export const COMPILER_FILE = 'agon-compiler.dll';
export const KEY_FILE = 'agon.key';
export const RULE_PROGRAM = 'agon-break-rule';

/** A public key without a private one. A project with a strong name can only open itself to an assembly that has a key too. */
const PUBLIC_KEY = '0024000004800000940000000602000000240000525341310004000001000100d35426b83763dca28784a20df26b5b59fba0a8ee730184a83472ca94a58eefa469eb0f3bfde2cd3ef205d3114999d6fd34fbbb7841af8457084eb9f520404c17f4b71162b41e8a4580182385e6badab05c099371d0642caa0e683edb357d2db6f0626795be42fc13cc9f4b8d083c82c3b33a30f609293db67116b0115b6c41c0';
export const KEY = Buffer.from(PUBLIC_KEY, 'hex');

/** Opens the internal members of the tested project to the rule. */
export const FRIEND = `[assembly: System.Runtime.CompilerServices.InternalsVisibleTo("${RULE_PROGRAM}, PublicKey=${PUBLIC_KEY}")]\n`;

const original = (name: string): string => `  <PropertyGroup>
    <AgonOriginal>$([MSBuild]::GetDirectoryNameOfFileAbove('$(MSBuildProjectDirectory)', '${name}'))</AgonOriginal>
  </PropertyGroup>
  <Import Project="$(AgonOriginal)/${name}" Condition="'$(AgonOriginal)' != ''" />`;

/** Keeps every output out of the sources, and compiles without starting a process. */
export const PROPS = `<Project>
  <UsingTask TaskName="Agon.Csc" AssemblyFile="$(MSBuildThisFileDirectory)${COMPILER_FILE}" />
  <PropertyGroup>
    <CopyLocalLockFileAssemblies>true</CopyLocalLockFileAssemblies>
  </PropertyGroup>
${original('Directory.Build.props')}
  <PropertyGroup>
    <AgonName>$(MSBuildProjectFullPath.Replace('$(AgonFolder)', '').Replace('_', '__').Replace('/', '_-'))</AgonName>
    <BaseIntermediateOutputPath>$(AgonTarget)/obj/$(AgonName)/</BaseIntermediateOutputPath>
    <BaseOutputPath>$(AgonTarget)/bin/$(AgonName)/</BaseOutputPath>
  </PropertyGroup>
</Project>
`;

/** Frameworks that the SDK does not know stop it, even when another one is built, so they are left out. */
export const TARGETS = `<Project>
${original('Directory.Build.targets')}
  <PropertyGroup>
    <AgonFrameworks>$(TargetFrameworks);$(TargetFramework)</AgonFrameworks>
    <TargetFrameworks>$([System.Text.RegularExpressions.Regex]::Replace('$(TargetFrameworks)', '$(AgonLeftOut)', ''))</TargetFrameworks>
  </PropertyGroup>
  <ItemGroup Condition="'$(MSBuildProjectFullPath)' == '$(AgonProject)'">
    <Compile Include="$(MSBuildThisFileDirectory)${FRIEND_FILE}" />
  </ItemGroup>
  <Target Name="AgonFrameworks">
    <Message Importance="High" Text="agon-frameworks|$([MSBuild]::Escape('$(AgonFrameworks)'))" />
  </Target>
  <Target Name="AgonOutput" AfterTargets="Build" Condition="'$(MSBuildProjectFullPath)' == '$(AgonProject)'">
    <Message Importance="High" Text="agon-output|$(TargetDir)" />
    <Message Importance="High" Text="agon-reference|%(ReferencePathWithRefAssemblies.FullPath)" />
    <Message Importance="High" Text="agon-reference|@(IntermediateAssembly->'%(FullPath)')" />
    <Message Importance="High" Text="agon-source|%(Compile.FullPath)" Condition="'%(Compile.FullPath)' == '$(AgonFile)'" />
  </Target>
</Project>
`;

/** The compiler task of the SDK starts a new process. This one runs the same compiler inside of the build. */
export const COMPILER = `using System;
using System.IO;
using System.Runtime.Loader;
using Microsoft.Build.Framework;

namespace Agon
{
    public sealed class Csc : Microsoft.CodeAnalysis.BuildTasks.Csc
    {
        protected override int ExecuteTool(string pathToTool, string responseFileCommands, string commandLineCommands)
        {
            var folder = Path.Combine(Path.GetDirectoryName(typeof(ITask).Assembly.Location), "Roslyn", "bincore");
            var arguments = Path.GetTempFileName();
            File.WriteAllText(arguments, responseFileCommands);
            var context = new AssemblyLoadContext("csc");
            context.Resolving += (_, name) => File.Exists(Path.Combine(folder, name.Name + ".dll")) ? context.LoadFromAssemblyPath(Path.Combine(folder, name.Name + ".dll")) : null;
            var compiler = context.LoadFromAssemblyPath(Path.Combine(folder, "csc.dll"));
            var output = new StringWriter();
            var (previousOutput, previousError) = (Console.Out, Console.Error);
            Console.SetOut(output);
            Console.SetError(output);
            try
            {
                return (int)compiler.EntryPoint.Invoke(null, new object[] { new[] { "/noconfig", "@" + arguments } });
            }
            finally
            {
                Console.SetOut(previousOutput);
                Console.SetError(previousError);
                foreach (var line in output.ToString().Split('\\n')) LogEventsFromTextOutput(line, MessageImportance.Low);
            }
        }
    }
}
`;

/** A regular expression for the frameworks to leave out of a list with semicolons. */
export const leftOut = (major: number): string =>
  `(?<=^|;)(?!\\s*(?:netstandard[\\d.]+|netcoreapp[\\d.]+|net(?:${Array.from({ length: Math.max(major - 4, 1) }, (_, index) => index + 5).join('|')})\\.0)\\s*(?:;|$))[^;]*(?:;|$)`;

/** Without its meaning for the command line of MSBuild. */
export const escaped = (text: string): string => [...text].map((character) => '%*?@$();\''.includes(character) ? `%${character.charCodeAt(0).toString(16)}` : character).join('');
