# Usage: ruby sign.rb <xcodeproj> <bundle id> <team id> <profile name>. Sets manual App Store signing on the
# app target's Release configuration: the Apple Distribution identity and the named App Store profile, whose
# aps-environment is production. Only the app target is touched; the Pods targets are left alone (they are not
# signed). Run by build-release.sh with a Ruby that has the xcodeproj gem (CocoaPods brings it).
require 'xcodeproj'

project_path, bundle, team, profile = ARGV
abort 'usage: ruby sign.rb <xcodeproj> <bundle id> <team id> <profile name>' unless profile && !profile.empty?

project = Xcodeproj::Project.open(project_path)
done = 0
project.targets.each do |t|
  t.build_configurations.each do |c|
    next unless c.build_settings['PRODUCT_BUNDLE_IDENTIFIER'] == bundle && c.name == 'Release'
    c.build_settings['DEVELOPMENT_TEAM'] = team
    c.build_settings['CODE_SIGN_STYLE'] = 'Manual'
    c.build_settings['CODE_SIGN_IDENTITY'] = 'Apple Distribution'
    c.build_settings['CODE_SIGN_IDENTITY[sdk=iphoneos*]'] = 'Apple Distribution'
    c.build_settings['PROVISIONING_PROFILE_SPECIFIER'] = profile
    puts "#{t.name} #{bundle} Release -> #{profile}"
    done += 1
  end
end
abort "no Release configuration for #{bundle}" if done.zero?
project.save
